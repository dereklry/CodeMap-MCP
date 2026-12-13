/** MCP stdio 真握手：默认 core（6 工具）与 CODEMAP_SURFACE=full（34 工具，含 shell_why）两面，外加 upsert/get/去重/拒绝等行为。 */
import assertStrict from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 断言计数：**不要硬写条数**。以前末行写死"55 assertions"，加断言忘了改数，
 * verify 的 `(\d+) assertions` 就从输出里取到一个过期数字（改成文案后甚至退回 fallback 正则，
 * 把 tools/list(6) 当成断言数记进 verify.run）。这里用一层计数代理，跑一条记一条。
 */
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
const project = mkdtempSync(join(tmpdir(), 'codemap-mcp-'));

function start(extraEnv) {
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', cli, 'serve', '--mcp'], {
    env: { ...process.env, CODEMAP_PROJECT: project, ...extraEnv },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  child.stderr.on('data', (d) => process.stderr.write(d));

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
        continue; // 忽略非协议输出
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
      const timer = setTimeout(() => reject(new Error(`timeout: ${method}`)), 15000);
      waiters.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
    });
  };
  const notify = (method, params) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
  const close = async () => {
    // Windows：子进程未退出时 db 文件被锁，rm 会 EBUSY；先等退出再删（带重试）
    await new Promise((resolve) => {
      if (child.exitCode !== null) return resolve();
      child.once('exit', resolve);
      child.kill();
      setTimeout(resolve, 3000);
    });
  };
  return { child, rpc, notify, close };
}

const initMsg = {
  protocolVersion: '2024-11-05',
  capabilities: {},
  clientInfo: { name: 'mcp-smoke', version: '0.0.1' },
};

try {
  // A. 默认面 = core：6 个恒常工具（E-2476 验收；P1′ 4→6：补 preflight 入口与 constraint_check 收尾）
  {
    const core = start({});
    try {
      const init = await core.rpc('initialize', initMsg);
      assert.equal(init.result.serverInfo.name, 'codemap');
      core.notify('notifications/initialized', {});
      const list = await core.rpc('tools/list', {});
      const names = list.result.tools.map((t) => t.name).sort();
      assert.deepEqual(
        names,
        ['constraint_check', 'element_get', 'element_search', 'preflight', 'project_brief', 'project_state'],
        '默认 core 暴露 6 个恒常工具（开工→改前→改后闭环）',
      );
      assert.ok(init.result.instructions.includes('0.0 preflight'), 'instructions 的取数阶梯把 preflight 排在最前');
      assert.ok(init.result.instructions.includes('场景表'), 'instructions 给场景表（要做什么→先调什么）');
      // core 面就得能用入口（否则新会话看不到主能力＝v2 §3 记过的真洞）。
      // 本夹具是空临时库、没有代码符号，所以这里只验"入口通不通/卡头在不在/拒绝规不规范"，
      // 分级与预算行为由 test/preflight-smoke.mjs（真 extract 的夹具）负责。
      const pf = await core.rpc('tools/call', { name: 'preflight', arguments: { query: 'freezeLayout', budget: 1500 } });
      const pfText = pf.result.content[0].text;
      assert.ok(pfText.includes('改前卡 ·'), 'core 面 preflight 出卡头');
      assert.ok(pfText.includes('没有落点') || /必看 \d/.test(pfText), 'core 面 preflight：有数据给必看条数，没数据如实说没有落点');
      assert.ok(pfText.includes('[budget '), 'core 面 preflight 带预算尾标');
      console.log('✔ core 面：tools/list(6) + preflight 入口可用');
    } finally {
      await core.close();
    }
  }

  // B. CODEMAP_SURFACE=full：34 个工具 + 行为
  {
    const full = start({ CODEMAP_SURFACE: 'full' });
    try {
      const init = await full.rpc('initialize', initMsg);
      assert.ok(init.result.instructions.includes('E-'), 'instructions 返回了编号约定');
      assert.ok(
        init.result.instructions.includes('【A 看进展') &&
          init.result.instructions.includes('【B 改前看约束') &&
          init.result.instructions.includes('【C 改完表达约束'),
        'instructions 给 A/B/C 三段流程',
      );
      full.notify('notifications/initialized', {});

      const list = await full.rpc('tools/list', {});
      const names = list.result.tools.map((t) => t.name).sort();
      assert.deepEqual(
        names,
        [
          'bugfix_record',
          'chains',
          'change_feed',
          'change_record',
          'code_map',
          'constraint_check',
          'constraint_declare',
          'constraint_infer',
          'constraint_search',
          'constraint_verify',
          'constraints',
          'curation_set',
          'design_vs_code',
          'element_ego',
          'element_get',
          'element_overview',
          'element_search',
          'element_upsert',
          'field_confirm',
          'impact',
          'inbox',
          'preflight',
          'project_brief',
          'project_state',
          'pulse',
          'relation_create',
          'relation_set_status',
          'roadmap',
          'self_check',
          'shell_report',
          'shell_why',
          'thread_post',
          'verify',
          'view_get',
        ],
        'full 面三十四个工具（含 preflight 入口、constraint_search 拆名、约束声明/核验、壳核验 shell_report·shell_why 与写面）',
      );

      const overview = await full.rpc('tools/call', { name: 'element_overview', arguments: { budget: 3000 } });
      const ov = overview.result.content[0].text;
      assert.ok(ov.includes('overview ·') && ov.includes('elements=') && ov.includes('types:'), 'overview 是紧凑地图');
      assert.ok(ov.includes('[budget ') && ov.includes('/3000]'), '返回带预算用量');

      const created = await full.rpc('tools/call', {
        name: 'element_upsert',
        arguments: {
          type: 'mcp_server',
          name: 'dsh-codegraph-mcp',
          summary: 'CodeGraph 的 MCP 接线',
          fields: { transport: { value: 'stdio' }, tools: { value: ['explore'], inferred: true } },
        },
      });
      const createdText = created.result.content[0].text;
      assert.ok(createdText.startsWith('E-1 mcp_server'), 'upsert 返回紧凑元素卡');
      assert.ok(createdText.includes('ai_draft') && createdText.includes('fields(2)'), 'AI 写 = ai_draft');

      const got = await full.rpc('tools/call', { name: 'element_get', arguments: { eid: 'E-1', budget: 4000 } });
      const gotText = got.result.content[0].text;
      assert.ok(gotText.includes('dsh-codegraph-mcp') && gotText.includes('transport'), '取回字段');
      assert.ok(!gotText.trimStart().startsWith('{'), '不是缩进 JSON（省 token）');

      const again = await full.rpc('tools/call', { name: 'element_get', arguments: { eid: 'E-1', budget: 4000 } });
      assert.ok(again.result.content[0].text.includes('未变'), '同版本重复取会省略（会话去重）');

      const refused = await full.rpc('tools/call', {
        name: 'element_upsert',
        arguments: { eid: 1, fields: { transport: { value: 'x', state: 'aligned' } } },
      });
      const refusedText = refused.result.content[0].text;
      assert.ok(refusedText.startsWith('⚠️ 未完成'), '拒绝是 success-shaped 文本');
      assert.ok(!refused.result.isError, '不设 isError（避免 agent 弃用工具）');

      const search = await full.rpc('tools/call', { name: 'element_search', arguments: { query: 'codegraph' } });
      const searchText = search.result.content[0].text;
      assert.ok(searchText.includes('search ·') && searchText.includes('E-1'));
      assert.ok(searchText.includes('/5000]'), '未给 budget 时按规模分档（临时库 small=5000）');

      const state = await full.rpc('tools/call', { name: 'project_state', arguments: { budget: 1200 } });
      const st = state.result.content[0].text;
      assert.ok(st.includes('state ·') && st.includes('elements=') && st.includes('status:'), 'project_state 是紧凑状态摘要');
      assert.ok(st.includes('constraints: L1 事故'), 'project_state 带约束分级计数');
      assert.ok(st.includes('[budget '), 'project_state 带预算');
      assert.ok(!st.trimStart().startsWith('{'), 'project_state 不是缩进 JSON');
      const curM = [...st.matchAll(/since=(\d+)/g)].pop();
      assert.ok(curM, 'project_state 给出 next since 游标');
      const st2 = (await full.rpc('tools/call', { name: 'project_state', arguments: { since: Number(curM[1]) } })).result.content[0].text;
      assert.ok(st2.includes('未变'), 'project_state 带 since 无变化回"未变"');

      const brief = (await full.rpc('tools/call', { name: 'project_brief', arguments: { budget: 1200 } })).result.content[0].text;
      assert.ok(brief.includes('brief ·') && brief.includes('shape '), 'project_brief 给开工四件套');
      assert.ok(brief.includes('runbook='), 'brief 标明 runbook 来源（field/auto/none）');
      assert.ok(brief.includes('[budget '), 'brief 带预算');

      const self = (await full.rpc('tools/call', { name: 'self_check', arguments: { budget: 800 } })).result.content[0].text;
      assert.ok(self.includes('self ·') && self.includes('integrity'), 'self_check 给完整性/构建/运行态');
      assert.ok(self.includes('tier small'), 'self_check 给规模档位（临时库 small）');
      assert.ok(self.includes('session '), 'self_check 给会话账本用量');

      const cmap = (await full.rpc('tools/call', { name: 'code_map', arguments: { query: 'codegraph' } })).result.content[0].text;
      assert.ok(cmap.startsWith('where '), 'code_map 给 where 头');
      const imp = (await full.rpc('tools/call', { name: 'impact', arguments: { eid: 'E-1' } })).result.content[0].text;
      assert.ok(imp.startsWith('impact E-1'), 'impact 给影响面头');
      const ch = (await full.rpc('tools/call', { name: 'chains', arguments: { eid: 'E-1' } })).result.content[0].text;
      assert.ok(ch.includes('chains E-1') && ch.includes('0 条链'), 'chains 给链视图头（本库无链时如实报 0，不编造）');
      const chBad = (await full.rpc('tools/call', { name: 'chains', arguments: { eid: 'E-9999' } })).result.content[0].text;
      assert.ok(chBad.startsWith('⚠️ 未完成') || chBad.includes('没有 E-9999'), 'chains 找不到元素也是 success-shaped');

      // 写面闭环（P6）
      const e2 = await full.rpc('tools/call', {
        name: 'element_upsert',
        arguments: { type: 'tool', name: 'probe-tool', summary: '写面测试用的第二个元素' },
      });
      const e2Text = e2.result.content[0].text;
      assert.ok(e2Text.startsWith('E-2 tool'), '第二个元素 E-2');
      const relP = (await full.rpc('tools/call', {
        name: 'relation_create',
        arguments: { src: 'E-1', dst: 'E-2', kind: 'serves', note: '写面 smoke' },
      })).result.content[0].text;
      assert.ok(relP.includes('pending') && relP.includes('待人确认'), 'relation_create：agent 建边默认 pending');
      const relA = (await full.rpc('tools/call', {
        name: 'relation_set_status',
        arguments: { src: 'E-1', dst: 'E-2', kind: 'serves', status: 'active' },
      })).result.content[0].text;
      assert.ok(relA.includes('active'), 'relation_set_status：确认后 active');
      const chg = (await full.rpc('tools/call', {
        name: 'change_record',
        arguments: { elements: ['E-1'], intent: '写面 smoke 意图' },
      })).result.content[0].text;
      assert.ok(chg.startsWith('change C-'), 'change_record：给 C-号');
      const fc = (await full.rpc('tools/call', {
        name: 'field_confirm',
        arguments: { eid: 'E-1', key: 'transport', verdict: 'consistent', findings: 'smoke' },
      })).result.content[0].text;
      assert.ok(fc.includes('ai_confirm') && fc.includes('aligned 只能人'), 'field_confirm：到 ai_confirm，不碰 aligned');
      const inb = (await full.rpc('tools/call', { name: 'inbox', arguments: {} })).result.content[0].text;
      assert.ok(inb.startsWith('inbox ·'), 'inbox：给待处理头');
      const tp = (await full.rpc('tools/call', {
        name: 'thread_post',
        arguments: { eid: 'E-1', body: '写面 smoke 留言', title: 'smoke' },
      })).result.content[0].text;
      assert.ok(tp.startsWith('thread T-'), 'thread_post：给 thread 号');
      const inb2 = (await full.rpc('tools/call', { name: 'inbox', arguments: {} })).result.content[0].text;
      assert.ok(inb2.includes('写面 smoke 留言'), 'inbox：能看到刚发的留言');
      const vw = (await full.rpc('tools/call', { name: 'view_get', arguments: {} })).result.content[0].text;
      assert.ok(vw.startsWith('view current') && vw.includes('还没有 UI 上报'), 'view_get：无上报时如实报（不编造）');

      // 裁剪授权（E-2470）：hidden → 复推禁令 → normal 恢复
      const cu = (await full.rpc('tools/call', {
        name: 'curation_set',
        arguments: { eid: 'E-1', key: 'transport', attention: 'hidden' },
      })).result.content[0].text;
      assert.ok(cu.includes('hidden') && cu.includes('不再默认提'), 'curation_set：hidden 入表');
      const cuBlocked = (await full.rpc('tools/call', {
        name: 'element_upsert',
        arguments: { eid: 1, fields: { transport: { value: 'zzz' } } },
      })).result.content[0].text;
      assert.ok(cuBlocked.startsWith('⚠️ 未完成') && cuBlocked.includes('已被用户隐藏'), '复推禁令：hidden 字段写入被拒');
      const cu2 = (await full.rpc('tools/call', {
        name: 'curation_set',
        arguments: { eid: 'E-1', key: 'transport', attention: 'normal' },
      })).result.content[0].text;
      assert.ok(cu2.includes('normal'), 'curation_set：normal 恢复');

      const feed = (await full.rpc('tools/call', { name: 'change_feed', arguments: { budget: 700 } })).result.content[0].text;
      assert.ok(feed.startsWith('feed ·'), 'change_feed 给批次');
      const rm = (await full.rpc('tools/call', { name: 'roadmap', arguments: {} })).result.content[0].text;
      assert.ok(rm.startsWith('roadmap ·'), 'roadmap 给分层');

      const cons = (await full.rpc('tools/call', { name: 'constraints', arguments: { query: '软删' } })).result.content[0].text;
      assert.ok(cons.startsWith('constraints '), 'constraints 给清单头');
      const consCode = (await full.rpc('tools/call', { name: 'constraints', arguments: { tier: 'bugfix' } })).result.content[0].text;
      assert.ok(consCode.startsWith('constraints ') && consCode.includes('tier=bugfix'), 'constraints 支持 tier=bugfix 代码约束（兼容保留）');
      // P1′ 拆名：代码约束走 constraint_search，缺省跨四等级
      const cs = (await full.rpc('tools/call', { name: 'constraint_search', arguments: { query: '残影' } })).result.content[0].text;
      assert.ok(cs.startsWith('constraints ') && cs.includes('tier=all'), 'constraint_search 缺省跨等级（tier=all）');
      const csBad = (await full.rpc('tools/call', { name: 'constraint_search', arguments: {} })).result.content[0].text;
      assert.ok(csBad.includes('未完成（missing_args）'), 'constraint_search 三个条件都不给时明确拒绝');
      // P1′ 入口：eid 入参 / 缺参拒绝 / 小预算下必看段不被截掉
      const pf2 = (await full.rpc('tools/call', { name: 'preflight', arguments: { eid: 'E-1', budget: 800 } })).result.content[0].text;
      assert.ok(pf2.startsWith('改前卡 · E-1') || pf2.includes('没有落点'), 'preflight 支持 eid 入参');
      const pf3 = (await full.rpc('tools/call', { name: 'preflight', arguments: {} })).result.content[0].text;
      assert.ok(pf3.includes('未完成（missing_query）'), 'preflight 无 query/eid 时明确拒绝');
      const pf4 = (await full.rpc('tools/call', { name: 'preflight', arguments: { query: 'freezeLayout', budget: 600 } })).result.content[0].text;
      assert.ok(pf4.includes('没有落点') && pf4.includes('[budget '), '空库下 preflight 不编造落点，仍给预算尾标与下一步');
      const ver = (await full.rpc('tools/call', { name: 'verify', arguments: {} })).result.content[0].text;
      assert.ok(ver.startsWith('verify ·'), 'verify 给运行记录头');

      const pl = (await full.rpc('tools/call', { name: 'pulse', arguments: { days: 7 } })).result.content[0].text;
      assert.ok(pl.startsWith('pulse · 近 7 天'), 'pulse 给窗口');
      const rec = (await full.rpc('tools/call', { name: 'design_vs_code', arguments: {} })).result.content[0].text;
      assert.ok(rec.startsWith('reconcile ·'), 'design_vs_code 给对账头');

      // P6 声明 → 核验
      const dec = (await full.rpc('tools/call', { name: 'constraint_declare', arguments: { eid: 'E-1', kind: 'ORDER', statement: '冒烟声明：必须先排序' } })).result.content[0].text;
      assert.ok(dec.startsWith('已声明'), `constraint_declare 给声明回执：${dec.slice(0, 60)}`);
      const cver = (await full.rpc('tools/call', { name: 'constraint_verify', arguments: { eid: 'E-1' } })).result.content[0].text;
      assert.ok(cver.startsWith('verify E-'), `constraint_verify 给核验头：${cver.slice(0, 60)}`);
      assert.ok(cver.includes('missing'), '无抽取时声明应判 missing');

      // L1：工具暴露 + 无有效落点时 success-shaped 拒绝（真行为在 bugfix-smoke）
      const bf = (await full.rpc('tools/call', {
        name: 'bugfix_record',
        arguments: { symptom: '冒烟残影', statement: '冒烟：同一元素只能有一个节点', sites: ['nope#nope'], commit: 'abc1234' },
      })).result.content[0].text;
      assert.ok(bf.includes('未完成') || bf.startsWith('已记录 L1'), `bugfix_record 有回执：${bf.slice(0, 60)}`);

      const ci = (await full.rpc('tools/call', { name: 'constraint_infer', arguments: { eid: 'E-1' } })).result.content[0].text;
      assert.ok(ci.includes('未完成') || ci.startsWith('infer E-'), `constraint_infer 有回执：${ci.slice(0, 60)}`);

      // v3：壳核验 + 收尾闸（只读回执形态）
      const shr = (await full.rpc('tools/call', { name: 'shell_report', arguments: { files: ['src/core/shell.ts'] } })).result.content[0].text;
      assert.ok(shr.includes('壳核验'), `shell_report 给核验头：${shr.slice(0, 50)}`);
      // 看到 "// @ctl <Mxx> <E号> …" 但不知道这是什么的人（没被协议告知过的 AI）走的这条口子——夹具是空目录，现造一个带申报的文件
      writeFileSync(
        join(project, 'why-demo.ts'),
        [
          "'use strict';",
          '// @ctl M05 E-700001 入选排序 · codemap shell why E-700001 @ctl-end',
          'export function pick(items) {',
          '  items.sort((a, b) => a.k.localeCompare(b.k));',
          '  return items.slice(0, 3);',
          '}',
        ].join(String.fromCharCode(10)) + String.fromCharCode(10),
        'utf8',
      );
      const why = (await full.rpc('tools/call', { name: 'shell_why', arguments: { file: 'why-demo.ts' } })).result.content[0].text;
      assert.ok(why.includes('壳详情'), `shell_why 给详情头：${why.slice(0, 50)}`);
      assert.ok(why.includes('①类别 M05') && why.includes('E-700001') && why.includes('入选排序'), 'shell_why 摊开四件：类别／E 号／行角色／命令');
      assert.ok(why.includes('codemap shell why E-700001'), 'shell_why 把注释里那句命令原样带回来（照着敲就对）');
      assert.ok(why.includes('未纳管'), '没有登记表就直说未纳管，不冒充送达');
      const whyEid = (await full.rpc('tools/call', { name: 'shell_why', arguments: { eid: 'E-999999' } })).result.content[0].text;
      assert.ok(whyEid.includes('库里没有'), `按 E 号查：查不到就直说，不编：${whyEid.slice(0, 60)}`);
      const whyLine = (await full.rpc('tools/call', { name: 'shell_why', arguments: { file: 'why-demo.ts', line: 1 } })).result.content[0].text;
      assert.ok(whyLine.includes('没有申报行'), `按行查不到时直说，不编：${whyLine.slice(0, 60)}`);
      const gate = (await full.rpc('tools/call', { name: 'constraint_check', arguments: { files: ['src/core/check.ts'] } })).result.content[0].text;
      assert.ok(gate.startsWith('约束闸') && gate.includes('next '), 'constraint_check 给闸头与 next');

      // C4 十任务实测缺口（2026-10-26）：chains/impact 只收 E-号/ref，符号名被拒 → 模型被迫先 code_map 落号。
      // 现在唯一符号名也能解析（多义仍要求给 E 号）。放在最后：它会占一个新 E 号，不能顶掉前面 E-2 的断言。
      const seedSym = await full.rpc('tools/call', {
        name: 'element_upsert',
        arguments: {
          type: 'code_symbol',
          ref: 'mcp-smoke:symbol:nameOnlyProbe',
          name: 'nameOnlyProbe',
          fields: { file: { value: 'src/x.ts' }, line: { value: 1 } },
        },
      });
      assert.ok(!seedSym.result.isError, '种一个 code_symbol 供名字解析测试');
      const chName = (await full.rpc('tools/call', { name: 'chains', arguments: { eid: 'nameOnlyProbe' } })).result.content[0].text;
      assert.ok(!chName.includes('bad_eid') && !chName.includes('唯一符号名'), `chains 接受唯一符号名（实得：${chName.slice(0, 60)}）`);
      const imName = (await full.rpc('tools/call', { name: 'impact', arguments: { eid: 'nameOnlyProbe' } })).result.content[0].text;
      assert.ok(!imName.includes('bad_eid') && !imName.includes('唯一符号名'), 'impact 也接受唯一符号名');
      const chNone = (await full.rpc('tools/call', { name: 'chains', arguments: { eid: '不存在的符号xyz' } })).result.content[0].text;
      assert.ok(chNone.includes('唯一符号名'), '解析不到时，拒绝信息说明"可用唯一符号名"（不误导成只收 E 号）');

      console.log(
        `✔ mcp smoke: ${assertCount} assertions · core(6, 含 preflight 入口可用) / full(34) / A-B-C 三段流程 / overview / upsert / get / 去重 / success-shaped 拒绝 / project_state(增量+约束计数) / brief / self_check(档位+账本) / code_map / impact / chains / 写面(relation/change/confirm/inbox/thread) / view_get / curation_set(复推禁令) / change_feed / roadmap / constraints(tier 兼容) / constraint_search(拆名) / preflight(入口·eid·拒绝·空库不编造) / 约束声明核验 / 壳核验 shell_report·shell_why（看到 @ctl 注释就用它查类别/id/行角色）/ 收尾闸 constraint_check / L1 事故约束 / 事故推断 / verify / pulse / design_vs_code 全通`,
      );
    } finally {
      await full.close();
    }
  }
} finally {
  rmSync(project, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
