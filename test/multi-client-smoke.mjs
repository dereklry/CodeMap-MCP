/**
 * 多客户端 smoke（D35，2026-11-03）：三个 stdio 进程分别 initialize 成不同客户端
 * （dsh / workbuddy / claude-code），**同时**写同一个 .codemap/plat.db。
 *
 * 验收四件（都是"多 agent 真接一次"必须过的）：
 *   ① 并发写不把 SQLITE_BUSY 抛给调用方（busy_timeout + BEGIN IMMEDIATE + 重试）
 *   ② 写入不丢不串：24 次 upsert → 24 个不同 E 号
 *   ③ 批次带 actor：change_feed 能看出这批是谁写的（@workbuddy/0.0.1 …）
 *   ④ 写后去重缓存失效：同一个客户端先取→"未变"，写完再取→出正文（不串客户端）
 */
import assertStrict from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// 断言计数用代理，别在末行硬写条数（见 mcp-smoke 档头）
let assertCount = 0;
const assert = new Proxy(assertStrict, {
  get: (t, k) => {
    const v = t[k];
    return typeof v === 'function'
      ? (...a) => {
          assertCount++;
          return v(...a);
        }
      : v;
  },
});

const here = dirname(fileURLToPath(import.meta.url));
const cli = join(here, '..', 'dist', 'cli.js');
const project = mkdtempSync(join(tmpdir(), 'codemap-multi-'));

function start(clientName) {
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', cli, 'serve', '--mcp'], {
    env: { ...process.env, CODEMAP_PROJECT: project, CODEMAP_SURFACE: 'full' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (d) => {
    stderr += d.toString('utf8');
    process.stderr.write(d);
  });

  let buf = '';
  const waiters = new Map();
  child.stdout.on('data', (d) => {
    buf += d.toString('utf8');
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg.id != null && waiters.has(msg.id)) {
        waiters.get(msg.id)(msg);
        waiters.delete(msg.id);
      }
    }
  });

  let nextId = 1;
  const rpc = (method, params) => {
    const id = nextId++;
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timeout: ${method} (${clientName})`)), 30000);
      waiters.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
    });
  };
  const notify = (method, params) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
  const init = async () => {
    const r = await rpc('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: clientName, version: '0.0.1' },
    });
    notify('notifications/initialized', {});
    return r;
  };
  const close = async () => {
    await new Promise((resolve) => {
      if (child.exitCode !== null) return resolve();
      child.once('exit', resolve);
      child.kill();
      setTimeout(resolve, 3000);
    });
  };
  // MCP 级错误（参数校验等）没有 result：包成一句话，让断言能说清楚坏在哪
  const call = async (name, args) => {
    const msg = await rpc('tools/call', { name, arguments: args });
    if (msg.error) return `⚠️ MCP error: ${msg.error.message ?? JSON.stringify(msg.error)}`;
    return msg.result.content[0].text;
  };
  return { clientName, init, rpc, call, close, stderr: () => stderr };
}

const clients = ['dsh', 'workbuddy', 'claude-code'].map(start);

try {
  await Promise.all(clients.map((c) => c.init()));

  // 0. 三个进程各自握手成功，服务端日志带上了客户端名
  //    （ready 行是收到 initialized 通知后才写的，和 init() 返回有一小段时差——轮询等它）
  const waitFor = async (pred, ms = 3000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      if (pred()) return true;
      await new Promise((r) => setTimeout(r, 25));
    }
    return false;
  };
  for (const c of clients) {
    const seen = await waitFor(() => c.stderr().includes(`client=${c.clientName}`));
    assert.ok(seen, `${c.clientName}：服务端认出了客户端身份`);
  }
  const list = await clients[0].rpc('tools/list', {});
  assert.equal(list.result.tools.length, 34, 'full 面 34 个工具（三个进程工具面一致）');

  // 1. 并发写：三家同时打 8 次 upsert（共 24 次，不排队）
  const perClient = new Map();
  const jobs = [];
  for (const c of clients) {
    perClient.set(c.clientName, []);
    for (let i = 0; i < 8; i++) {
      jobs.push({
        owner: c.clientName,
        p: c.call('element_upsert', {
          type: 'mcp_server',
          name: `mc-${c.clientName}-${i}`,
          summary: '多客户端并发写 smoke',
          fields: { transport: { value: 'stdio' } },
        }),
      });
    }
  }
  const written = await Promise.all(jobs.map((j) => j.p));
  const allEids = new Set();
  written.forEach((text, idx) => {
    const owner = jobs[idx].owner;
    assert.ok(!text.startsWith('⚠️'), `并发写不该失败（${owner}）：${text.slice(0, 120)}`);
    const m = /^E-(\d+)/.exec(text);
    assert.ok(m, `${owner}：upsert 回元素卡（E 号）`);
    if (m) {
      allEids.add(m[1]);
      perClient.get(owner).push(m[1]);
    }
  });
  assert.equal(allEids.size, 24, '24 次并发写拿到 24 个不同 E 号（没丢、没串号）');

  // 2. 每家各写一条 change_record（意图），批次要能标出是谁写的
  for (const c of clients) {
    const eid = `E-${perClient.get(c.clientName)[0]}`;
    const chg = await c.call('change_record', { elements: [eid], intent: `多客户端 smoke · ${c.clientName}` });
    assert.ok(chg.startsWith('change C-'), `${c.clientName}：change_record 成功`);
  }

  // 3. 换个客户端读 change_feed：三个 actor 都要出现（归属可读，不靠猜）
  const feed = await clients[0].call('change_feed', { since: 0, limit: 30, budget: 4000 });
  for (const name of ['dsh', 'workbuddy', 'claude-code']) {
    assert.ok(feed.includes(`@${name}/0.0.1`), `change_feed 能看到 @${name} 的写入归属`);
  }

  // 4. 写后去重缓存失效（且按客户端分区：别的客户端不会"替我记住"）
  const me = clients[1]; // workbuddy
  const mine = `E-${perClient.get('workbuddy')[0]}`;
  const first = await me.call('element_get', { eid: mine, budget: 2000 });
  assert.ok(!first.includes('未变'), '第一次取：给正文');
  const again = await me.call('element_get', { eid: mine, budget: 2000 });
  assert.ok(again.includes('未变'), '同版本再取：省略（去重还在工作）');
  await me.call('element_upsert', { eid: Number(mine.slice(2)), fields: { owner: { value: 'workbuddy' } } });
  const after = await me.call('element_get', { eid: mine, budget: 2000 });
  assert.ok(!after.includes('未变') && after.includes('owner'), '写完立刻失效：不会拿旧"未变"糊弄');

  // 5. 另一家看到的是完整正文（去重键按客户端分区）
  const other = await clients[2].call('element_get', { eid: mine, budget: 2000 });
  assert.ok(!other.includes('未变'), '另一个客户端第一次取同一元素：给正文，不沿用别人的"未变"');

  // 6. 并发写全程没有把 SQLITE_BUSY 漏给调用方
  for (const c of clients) {
    assert.ok(!/SQLITE_BUSY|database is locked/i.test(c.stderr()), `${c.clientName}：stderr 里没有 SQLITE_BUSY`);
  }

  console.log(`✔ multi-client smoke: ${assertCount} assertions · 三进程并发写 / 24 元素不丢 / change_feed 带 actor / 去重按客户端分区且写后失效 / 无 SQLITE_BUSY`);
} finally {
  for (const c of clients) await c.close();
  rmSync(project, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
