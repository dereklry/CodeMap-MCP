/**
 * 收尾闸冒烟（v3-c，2026-10-26）：白名单进闸 / --assert 显式才跑 / 红点名两出口 / 折叠封顶 /
 * supersede 留痕后不再拦 / 断言文件消失→changed（constraint-status 新分支）/ warn 级不阻塞（exit 0）。
 * 夹具：extract 出一条真 ORDER（形态 ok 的底座）；其余（断言消失/断言失败/L1/retired）手工种——
 * 不猜"这个形状会不会抽出 N 条"，只确定闸的行为。纯 JS（.mjs 不做类型剥离）。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from '../dist/store/db.js';
import { ElementService } from '../dist/core/elements.js';
import { extractProject } from '../dist/code/extract.js';
import { checkConstraints } from '../dist/core/constraint-status.js';
import { gateCheck, renderGate, supersedeConstraint } from '../dist/core/check.js';

const here = dirname(fileURLToPath(import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'codemap-check-'));
const root = join(dir, 'proj');
mkdirSync(join(root, 'src'), { recursive: true });
const node = process.execPath;
const db = openDb(root);
const svc = new ElementService(db);

let passed = 0;
const ok = (c, m) => {
  assert.ok(c, m);
  passed++;
};

try {
  writeFileSync(join(root, 'src', 'x.ts'), `export function pick(items: any[]) {\n  items.sort((a, b) => b.score - a.score);\n  return items.slice(0, 3);\n}\n`);
  writeFileSync(join(root, 'a-pass.mjs'), `console.log('✔ 夹具断言 · 1 条断言全过');\n`);
  writeFileSync(join(root, 'a-fail.mjs'), `console.error('🔴 夹具违例：应先排序再截断'); process.exit(1);\n`);

  db.prepare('INSERT INTO projects (name, root, created_at) VALUES (?, ?, ?)').run('fixture-check', root, new Date().toISOString());
  const pid = db.prepare(`SELECT id FROM projects WHERE name = 'fixture-check'`).get().id;
  extractProject(svc, db, 'fixture-check', root, {});

  const symEid = db.prepare(`SELECT eid FROM elements WHERE type='code_symbol' AND name='pick'`).get().eid;
  const order = db
    .prepare(
      `SELECT e.eid, e.ref FROM elements e WHERE e.type='constraint' AND e.deleted_at IS NULL
       AND json_extract((SELECT value FROM element_fields WHERE eid=e.eid AND key='kind'),'$') = 'ORDER'`,
    )
    .get();
  ok(!!order, `extract 出真 ORDER（E-${order?.eid ?? '?'}）`);

  /** 手工种一条约束：新 ref + project_id + references 边挂到 pick 符号 */
  const mkCons = (slot, fields) => {
    const ref = `fixture-check:constraint:${slot}`;
    const r = svc.upsert({ type: 'constraint', ref, name: `闸夹具 ${slot}`, summary: '闸冒烟', authorKind: 'agent', fields });
    assert.ok(r.ok, `种约束 ${slot}`);
    db.prepare('UPDATE elements SET project_id = ? WHERE ref = ?').run(pid, ref);
    const eid = db.prepare('SELECT eid FROM elements WHERE ref = ?').get(ref).eid;
    db.prepare(`INSERT OR IGNORE INTO relations (src, dst, kind, provenance, status, created_at) VALUES (?, ?, 'references', 'manual', 'active', ?)`).run(
      eid,
      symEid,
      new Date().toISOString(),
    );
    return eid;
  };
  // ORDER（真抽取）补断言字段 → 进闸且应绿
  const orderEid = order.eid;
  db.prepare('UPDATE elements SET project_id = ? WHERE eid = ?').run(pid, orderEid);
  svc.upsert({
    type: 'constraint',
    ref: order.ref,
    authorKind: 'agent',
    fields: { assertion: { value: 'a-pass.mjs' }, assert_verified: { value: 'green@x red-selftest@y' }, status: { value: 'active' } },
  });
  const goneEid = mkCons('declared:smokegone', {
    kind: { value: 'BOUND' },
    statement: { value: '闸夹具：断言文件已消失' },
    site: { value: 'src/x.ts:3' },
    basis: { value: 'declared' },
    assertion: { value: 'a-gone.mjs' },
    assert_verified: { value: 'green@x red-selftest@y' },
    status: { value: 'active' },
  });
  const failEid = mkCons('declared:smokefail', {
    kind: { value: 'GUARD' },
    statement: { value: '闸夹具：断言失败样本' },
    site: { value: 'src/x.ts:2' },
    basis: { value: 'declared' },
    assertion: { value: 'a-fail.mjs' },
    assert_verified: { value: 'green@x red-selftest@y' },
    status: { value: 'active' },
  });
  const l1Eid = mkCons('bugfix:smokel1', {
    kind: { value: 'FRAME' },
    statement: { value: '闸夹具：L1 无断言（进闸只有形态 unknown）' },
    site: { value: 'src/x.ts:1' },
    tier: { value: 'bugfix' },
    commit: { value: 'abc1234' },
  });
  const retiredEid = mkCons('declared:smokeretired', {
    kind: { value: 'IDEMPOTENT' },
    statement: { value: '闸夹具：已 supersede，不该再进闸' },
    site: { value: 'src/x.ts:2' },
    basis: { value: 'declared' },
    assertion: { value: 'a-fail.mjs' },
    status: { value: 'retired' },
  });
  // L2 自动约束（无断言字段）：只配 warn，不进闸
  const autoEid = mkCons('POLICY-auto:smoke', {
    kind: { value: 'POLICY' },
    statement: { value: '闸夹具：L2 自动——永不进断言闸' },
    site: { value: 'src/x.ts:1' },
  });

  // 1) 不开 --assert：不跑任何断言；但"断言文件消失"＝证据断了，形态核对层就应红（设计 §C2 防静默删）
  const r1 = gateCheck(db, root, ['src/x.ts'], { assert: false });
  ok(r1.entered === 4, `白名单进闸 4（ORDER/gone/fail/L1；retired 排除、L2 只 warn）——实际 ${r1.entered}`);
  ok(r1.reds.map((x) => x.eid).includes(goneEid) && !r1.reds.map((x) => x.eid).includes(failEid), '不开 --assert：消失红（证据断）但不跑失败红');
  ok(r1.greens === 3 && r1.reds.length === 1, `skip 跑法绿 3 红 1（绿 ${r1.greens} 红 ${r1.reds.length}）`);

  // 2) --assert：红点名；断言消失/失败各一名
  const r2 = gateCheck(db, root, ['src/x.ts'], { assert: true });
  const redEids = r2.reds.map((x) => x.eid);
  ok(redEids.includes(goneEid), '断言文件消失 → 红点名 gone');
  ok(redEids.includes(failEid), '断言失败 → 红点名 fail');
  ok(!redEids.includes(orderEid) && !redEids.includes(l1Eid), '通过/无断言不红');
  const txt = renderGate(r2);
  ok(txt.startsWith('约束闸') && txt.includes('二选一') && txt.includes('supersede'), '渲染给两出口（a 改回 / b supersede）');
  // constraint-status 新分支单独验
  const stGone = checkConstraints(db, [goneEid]).get(goneEid);
  ok(stGone?.state === 'changed' && (stGone.note ?? '').includes('断言文件消失'), `断言缺失→changed：${stGone?.state}`);

  // 3) 折叠封顶
  const r3 = gateCheck(db, root, ['src/x.ts'], { assert: true, maxReds: 1 });
  ok(r3.reds.length === 1 && r3.redsHidden >= 1, `红≤maxReds 其余折叠（${r3.reds.length}+隐${r3.redsHidden}）`);

  // 4) supersede：缺 reason 拒；留痕后不再拦
  const bad = supersedeConstraint(svc, db, goneEid, '');
  ok(!bad.ok && bad.hint.includes('reason'), 'supersede 缺 reason 被拒');
  const good = supersedeConstraint(svc, db, goneEid, '夹具：本冒烟有意解除该上限约束');
  ok(good.ok && good.hint.includes('retired'), 'supersede 留痕成功');
  const r4 = gateCheck(db, root, ['src/x.ts'], { assert: true });
  ok(!r4.reds.map((x) => x.eid).includes(goneEid) && r4.entered === 3, `supersede 后不再进闸（entered ${r4.entered}）`);
  const stRet = checkConstraints(db, [goneEid]).get(goneEid);
  ok(stRet?.state === 'ok' && (stRet.note ?? '').includes('supersede'), 'retired：状态核对"不再核对"');

  // 5) CLI 层：warn 级——有红也 exit 0；supersede CLI 校验
  const cliEnv = { ...process.env, CODEMAP_PROJECT: root };
  const cli = spawnSync(node, ['--disable-warning=ExperimentalWarning', join(here, '..', 'dist', 'cli.js'), 'constraints', 'check', 'src/x.ts', '--assert'], {
    cwd: root,
    encoding: 'utf8',
    env: cliEnv,
    timeout: 60000,
  });
  ok(cli.status === 0 && (cli.stdout || '').includes('约束闸'), `CLI 有红仍 exit 0（warn 级）：status=${cli.status}`);
  const cliSupBad = spawnSync(node, ['--disable-warning=ExperimentalWarning', join(here, '..', 'dist', 'cli.js'), 'constraints', 'supersede', `E-${failEid}`], {
    cwd: root,
    encoding: 'utf8',
    env: cliEnv,
    timeout: 60000,
  });
  ok(cliSupBad.status === 1 && (cliSupBad.stdout || '').includes('reason'), 'CLI supersede 缺 reason exit 1');
  const cliSupOk = spawnSync(node, ['--disable-warning=ExperimentalWarning', join(here, '..', 'dist', 'cli.js'), 'constraints', 'supersede', `E-${failEid}`, '--reason', '冒烟：解除失败夹具'], {
    cwd: root,
    encoding: 'utf8',
    env: cliEnv,
    timeout: 60000,
  });
  ok(cliSupOk.status === 0 && (cliSupOk.stdout || '').includes('retired'), 'CLI supersede 成功留痕');
} finally {
  db.close?.();
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
  } catch (e) {
    console.log(`note 临时目录未清（不影响结果）：${e.message.slice(0, 80)}`);
  }
}

console.log(`✔ check smoke: ${passed} assertions · 白名单/--assert/红点名/折叠/supersede/断言消失→changed/CLI warn 级 全通`);
