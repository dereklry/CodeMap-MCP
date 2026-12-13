/**
 * preflight／salience 冒烟（P1′，2026-10-26）。
 *
 * 夹具＝真 extract 出来的三个函数（保证 code_locations／file／project_id 是真的），
 * 再在其上手工种各等级的约束——**不猜"这个形状会不会抽出 N 条"**，只确定分级与送达的行为。
 * 覆盖：
 *   1. 必看① L1 事故；2. 必看② zone 写者＋结构性不变量；3. 必看③ VERSION 落在写路径；
 *   4. 该看⑤ 精确 L2·ORDER/GUARD；5. 可选⑧ inferred；6. 可选⑨ 注释 POLICY；
 *   7. own 与 neighbor 分账；own=0 时如实写「本点未登记」（不写"安全"）；
 *   8. 小预算下必看段不被截掉；9. 每次调用记 preflight.run（含实际展示的 E 号与级别，不存源码）；
 *   10. intent 只改同级顺序、不改有无；11. CLI 通路（--budget 的值不许混进 query）。
 * 纯 JS（.mjs 不做类型剥离）。
 */
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from '../dist/store/db.js';
import { ElementService } from '../dist/core/elements.js';
import { extractProject } from '../dist/code/extract.js';
import { preflightData } from '../dist/core/preflight.js';
import { FOLD, selectShown, showModeOf } from '../dist/core/salience.js';
import { renderPreflight } from '../dist/mcp/render.js';
import { SHELL_PROTOCOL_VERSION, shellStatusFor } from '../dist/core/shell.js';
import { frameworkHash } from '../dist/code/framework.js';

const here = dirname(fileURLToPath(import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'codemap-preflight-'));
const root = join(dir, 'proj');
mkdirSync(join(root, 'src'), { recursive: true });
const db = openDb(root);
const svc = new ElementService(db);
const now = new Date().toISOString();

let passed = 0;
const ok = (c, m) => {
  assert.ok(c, m);
  passed++;
};

try {
  writeFileSync(
    join(root, 'src', 'a.ts'),
    [
      'export function alpha(items: any[]) {',
      '  items.sort((a, b) => a.id - b.id);',
      '  return items.slice(0, 3);',
      '}',
      'export function beta(k: string, expectedVersion: number) {',
      "  if (expectedVersion !== 1) throw new Error('version_conflict');",
      "  localStorage.setItem('pos:' + k, String(Date.now()));",
      '  return k;',
      '}',
      '// 文字规定：入参不可为空',
      'export function gamma(list: any[]) {',
      '  if (!list) throw new Error("empty");',
      '  return list.map((x) => x.v);',
      '}',
      '',
    ].join('\n'),
  );
  db.prepare('INSERT INTO projects (name, root, created_at) VALUES (?, ?, ?)').run('fixture-pf', root, now);
  const pid = db.prepare(`SELECT id FROM projects WHERE name = 'fixture-pf'`).get().id;
  extractProject(svc, db, 'fixture-pf', root, {});

  const sym = (name) =>
    db.prepare(`SELECT eid FROM elements WHERE type='code_symbol' AND name = ? AND deleted_at IS NULL`).get(name)?.eid;
  const alpha = sym('alpha');
  const beta = sym('beta');
  const gamma = sym('gamma');
  ok(alpha && beta && gamma, `extract 出三个符号 alpha(E-${alpha ?? '?'}) beta(E-${beta ?? '?'}) gamma(E-${gamma ?? '?'})`);

  const setField = (eid, key, value) =>
    db
      .prepare(
        `INSERT OR REPLACE INTO element_fields (eid, key, value, state, origin, version, updated_at)
         VALUES (?, ?, ?, 'ai_draft', 'extract', 1, ?)`,
      )
      .run(eid, key, JSON.stringify(value), now);

  /** 种一条约束并挂 references 边到某个符号 */
  const mkCons = (slot, symEid, fields) => {
    const ref = `fixture-pf:constraint:${slot}`;
    const r = svc.upsert({ type: 'constraint', ref, name: `夹具 ${slot}`, summary: `夹具 ${slot}`, authorKind: 'agent', fields });
    assert.ok(r.ok, `种约束 ${slot}：${r.ok ? '' : r.reason}`);
    db.prepare('UPDATE elements SET project_id = ? WHERE ref = ?').run(pid, ref);
    const eid = db.prepare('SELECT eid FROM elements WHERE ref = ?').get(ref).eid;
    if (symEid) {
      db.prepare(
        `INSERT OR IGNORE INTO relations (src, dst, kind, provenance, status, created_at)
         VALUES (?, ?, 'references', 'manual', 'active', ?)`,
      ).run(eid, symEid, now);
    }
    return eid;
  };

  // ① L1 事故（必看）
  const l1 = mkCons('pf-l1', alpha, {
    kind: { value: 'FRAME' },
    statement: { value: '同一 E-号只能有一个 DOM 节点' },
    site: { value: 'src/a.ts:1' },
    tier: { value: 'bugfix' },
    basis: { value: 'bugfix' },
    symptom: { value: '拖动后旧位置留残影' },
    commit: { value: 'deadbeef' },
  });
  // ⑤ 精确 L2·ORDER（该看）——落点行就是 .sort 那行，形态在
  const order = mkCons('pf-order', alpha, {
    kind: { value: 'ORDER' },
    statement: { value: '先排序再截断' },
    site: { value: 'src/a.ts:2' },
    confidence: { value: 'exact' },
    basis: { value: 'code' },
  });
  // ⑧ 推断得出（可选）
  const inferred = mkCons('pf-infer', alpha, {
    kind: { value: 'BOUND' },
    statement: { value: '推断出来的上限' },
    site: { value: 'src/a.ts:3' },
    confidence: { value: 'inferred' },
    basis: { value: 'code' },
  });
  // ③ VERSION 落在写路径（必看）：beta 的 sinks 字段＝写终点，且形态（expectedVersion）真在代码里
  const ver = mkCons('pf-ver', beta, {
    kind: { value: 'VERSION' },
    statement: { value: '写前先比版本' },
    site: { value: 'src/a.ts:6' },
    confidence: { value: 'exact' },
    basis: { value: 'code' },
  });
  setField(beta, 'sinks', [{ kind: 'storage', target: 'localStorage', line: 7 }]);
  // ⑨ 注释 POLICY（可选）＋ GUARD 有测试引用（该看）
  mkCons('pf-policy', gamma, {
    kind: { value: 'POLICY' },
    statement: { value: '文字规定：入参不可为空' },
    site: { value: 'src/a.ts:10' },
    basis: { value: 'comment' },
    confidence: { value: 'exact' },
  });
  mkCons('pf-guard', gamma, {
    kind: { value: 'GUARD' },
    statement: { value: '前置校验：list 必须先判空' },
    site: { value: 'src/a.ts:12' },
    basis: { value: 'code' },
    confidence: { value: 'exact' },
    tests: { value: ['test/a-test.mjs'] },
  });
  // ② zone 写者：alpha 是 M03 的写者，不变量 cardinality
  setField(alpha, 'model_zones', [
    {
      model: 'M03',
      label: 'DOM 所有权/搬移',
      value: ['el.card'],
      invariant: 'cardinality',
      statement: '搬移：清层→早退→搬入，同一 key 只能一个节点',
      writer: 'src/a.ts#alpha',
      sites: [
        { file: 'src/a.ts', line: 1, symbol: 'alpha', role: 'writer' },
        { file: 'src/a.ts', line: 3, symbol: 'alpha', role: 'step' },
      ],
    },
  ]);
  // neighbor：gamma 调 alpha ⇒ gamma 身上的规则是"别处规则"
  db.prepare(
    `INSERT OR IGNORE INTO relations (src, dst, kind, provenance, status, created_at)
     VALUES (?, ?, 'calls', 'auto', 'active', ?)`,
  ).run(gamma, alpha, now);

  // —— 卡 1：alpha（L1 + zone 写者 + ORDER + inferred + neighbor）
  const d1 = preflightData(db, { query: 'alpha', project: 'fixture-pf' });
  ok(d1.focus && d1.focus.eid === alpha, `落点解析到 alpha（E-${d1.focus?.eid ?? '?'}）`);
  const mustEids = d1.salience.must.map((m) => m.eid);
  ok(mustEids.includes(l1), '必看含 L1 事故（规则①）');
  const mustZones = d1.salience.must.filter((m) => 'model' in m);
  ok(mustZones.length === 1 && mustZones[0].model === 'M03', '必看含 M03 写者（规则②·cardinality）');
  ok(d1.salience.should.some((s) => s.eid === order), '该看含精确 L2·ORDER（规则⑤）');
  ok(d1.salience.optional.some((s) => s.eid === inferred), '可选含 inferred（规则⑧）');
  ok(!mustEids.includes(inferred) && !mustEids.includes(order), '推断与 ORDER 没被抬进必看');
  ok(d1.ownCount >= 3 && d1.neighborCount >= 1, `own ${d1.ownCount}／neighbor ${d1.neighborCount} 分得开`);
  const r1 = renderPreflight(d1, 2600);
  const mustHead = /必看 \d+（[^）]*）/.exec(r1);
  ok(/必看 \d+（/.test(r1) && /该看 \d+/.test(r1), `抬头给出条数：${mustHead ? mustHead[0] : '无'}`);
  ok(r1.includes('残影') && r1.includes('deadbeef'), 'L1 的症状与 commit 上了卡（可追溯）');
  ok(r1.includes('因 ①') && r1.includes('因 ②'), '每条必看都写明命中的规则编号');
  // 噪声治理（2026-10-27 晚）：该看/可选每行也要带规则编号＋短理由，同文件给距离
  ok(/该看 \d+[^\n]*\n(?:[^\n]*\n)*?\s+\S+ .* · 因 [⑤-⑦]/.test(r1) || /因 ⑤|因 ⑥|因 ⑦/.test(r1), `该看行带规则编号（实得：${(r1.match(/因 [⑤⑥⑦][^\n|｜]*/g) ?? []).slice(0, 2).join(' / ') || '无'}）`);
  ok(/（离 L[+-]?\d+）/.test(r1), '同文件的条目给出「离我 L±N」（一眼看出是手边还是隔了半条街）');
  {
    // 测试侧符号单列：断言/夹具里的辅助函数不该跟"别处的规矩"混在一起
    const dT = {
      ...d1,
      others: [
        { eid: 9001, name: 'helperInTest', file: 'test/asserts/x.mjs', line: 3, project: 'p', absPath: null, module: null },
        { eid: 9002, name: 'realOther', file: 'src/b.ts', line: 9, project: 'p', absPath: null, module: null },
      ],
    };
    const rT = renderPreflight(dT, 2600);
    ok(rT.includes('测试侧引用') && rT.includes('不是别处的规矩'), '测试侧符号单列成「测试侧引用」');
    ok(/其它落点：[^\n]*realOther/.test(rT) && !/其它落点：[^\n]*helperInTest/.test(rT), '「其它落点」里不再混 test/ 符号');
  }
  ok(r1.includes('折成计数'), '可选折成计数、不占上下文');
  ok(r1.includes('改后 codemap constraints check src/a.ts'), '给出可直接跑的核验命令');

  // —— 卡 2：beta（VERSION 在写路径上 → 必看③，且形态真在代码里，不是靠 stale 抬的）
  const d2 = preflightData(db, { eid: beta });
  ok(d2.salience.must.some((m) => m.eid === ver), 'VERSION 落在写路径 → 必看（规则③）');
  const r2 = renderPreflight(d2, 1500);
  ok(r2.includes('③VERSION 落在写路径'), '理由写明"落在写路径（该符号有写出终点）"');

  // —— 卡 3：小预算不截必看
  const r3 = renderPreflight(d1, 700);
  ok(r3.includes('同一 E-号只能有一个 DOM 节点') && r3.includes('截断'), '预算 700：必看全文仍在，其余标"截断"');
  ok(r3.length < 1300, `小预算卡没失控（实际 ${r3.length} 字）`);

  // —— 卡 4：查无落点时不编造
  const d4 = preflightData(db, { query: '__nope__' });
  ok(!d4.focus, '查无此符号时不编造落点');
  ok(d4.salience.unregistered && d4.next.length > 0, '空卡如实标未登记并给下一步');

  // —— 卡 5：own=0 的点要写"本点未登记"，不写"安全"
  const d5 = preflightData(db, { eid: gamma });
  const r5 = renderPreflight(d5, 2200);
  ok(d5.ownCount >= 1, `gamma 自己的规则取到了（own ${d5.ownCount}）`);
  ok(!r5.includes('安全'), '卡上不出现"安全"这种结论');

  // —— 卡 8：现场送达三态（P1/P2 修复的回归；2026-10-27 起＝登记表口径）
  // 背景一（2026-10-26）：preflight 曾用 text.includes('codemap-shell') 判挂壳 → 注释里提到这五个字就算壳。
  // 背景二（2026-10-27，用户改定）：文件头那行 v1 壳块注释**已取消**，纳管看项目根的 codemap.shell.json。
  // 两种"看起来像壳"都不算：登记表里没这一条 ＝ 未纳管，绝不说"不需调用就能看到"。
  {
    const H = frameworkHash();
    const aTs = join(root, 'src', 'a.ts');
    const regPath = join(root, 'codemap.shell.json');
    const writeReg = (version, framework, note) =>
      writeFileSync(regPath, JSON.stringify({ 'codemap-shell': version, framework, note, files: [{ path: 'src/a.ts', models: 'auto', since: '2026-10-27' }] }, null, 2) + '\n');

    const s1 = shellStatusFor(aTs);
    ok(!s1.mounted, 'P1：登记表里没这一条＝未纳管（注释里写什么都不算）');
    appendFileSync(aTs, '\n// 说明：本文件头写着 codemap-shell 也不算纳管；下面这行 @ctl 只是示例\n// @ctl M05 - 示例标注，不生效 · codemap shell why a.ts @ctl-end\n');
    writeReg(SHELL_PROTOCOL_VERSION, H, 'x');
    ok(shellStatusFor(aTs).mounted, 'P1 反证：登记进表才生效（同一文件，内容一字未改）');
    rmSync(regPath);
    const s1b = shellStatusFor(aTs);
    ok(!s1b.mounted && s1b.line === null, 'P1：撤掉登记表 → 立刻回到未纳管');

    // 头部残留 v1 壳块注释：只报行号，不参与判定
    const legacy = join(root, 'src', 'legacy.ts');
    writeFileSync(legacy, `// codemap-shell v1 · models:auto · framework:${H}\nexport const z = 1;\n`);
    const sL = shellStatusFor(legacy);
    ok(!sL.mounted && sL.legacyHeader === 1, `P2：v1 头部壳块注释已失效（legacyHeader=${sL.legacyHeader}，mounted=false）`);
    writeReg(SHELL_PROTOCOL_VERSION, H, 'yy');
    const sL2 = shellStatusFor(legacy);
    ok(sL2.mounted === false, 'P2：文件在登记表里没条目时，残留壳块注释也不会让它生效');
    appendFileSync(regPath, ''); // 保持 mtime 单调，避免同毫秒同尺寸的缓存碰撞

    // 版本旧／哈希旧：都判 stale 并给出原因
    writeReg(0, H, 'old-version-of-the-registry');
    const s3 = shellStatusFor(aTs);
    ok(s3.mounted && s3.versionOld, 'P2：登记表协议版本旧 → versionOld');
    writeReg(SHELL_PROTOCOL_VERSION, 'deadbeef', 'stale-framework-hash-here');
    const s4 = shellStatusFor(aTs);
    ok(s4.mounted && !s4.versionOld && s4.hashStale, 'P2：框架哈希不一致 → hashStale（sync 刷的就是这一处）');
    writeReg(SHELL_PROTOCOL_VERSION, H, 'back-to-current-framework-hash');
    ok(shellStatusFor(aTs).hashStale === false, 'P2：表头对齐后不再 stale');

    // 端到端：未纳管时卡上必须如实写"未纳管／示例不生效"，不给"不需调用就能看到"
    rmSync(regPath);
    const dShell = preflightData(db, { query: 'alpha', project: 'fixture-pf' });
    const rShell = renderPreflight(dShell, 2200);
    ok(dShell.delivery.state === 'none', `P1 端到端：没有登记表条目就判未纳管（实得 ${dShell.delivery.state}）`);
    ok(dShell.delivery.exampleCtl >= 1, `P1：未纳管时 @ctl 记进 exampleCtl 而非 annotated（实得 ${dShell.delivery.exampleCtl}）`);
    ok(/现场：\*\*未纳管\*\*/.test(rShell) && rShell.includes('不生效'), 'P1：卡上如实写"未纳管／示例不生效"');
    ok(!rShell.includes('不需调用就能看到'), 'P1：0 条生效标注时绝不给"不需调用就能看到"这句承诺');
  }

  // —— 卡 6：intent 只改顺序不改有无
  const dUi = preflightData(db, { query: 'alpha', project: 'fixture-pf', intent: 'ui' });
  const setOf = (d) =>
    [...d.salience.must, ...d.salience.should, ...d.salience.optional].map((x) => ('eid' in x ? x.eid : x.model)).sort().join(',');
  ok(setOf(dUi) === setOf(d1), 'intent=ui 前后条目集合一致（只排序，不藏东西）');
  ok(dUi.salience.must.length === d1.salience.must.length, 'intent=ui 不减少必看条数');

  // —— 卡 7：折叠（C5 第二轮）——全文行封顶、必看不丢、折叠可展开、选择器与渲染同源
  {
    const fake = (eid, kind, sal) => ({ eid, kind, statement: `规则${eid}`, site: 'src/a.ts:1', tier: 'auto', scope: 'own', salience: sal, reasons: ['⑤精确 L2·形态类'] });
    const must4 = [fake(1, 'ORDER', 'must'), fake(2, 'BOUND', 'must'), fake(3, 'FRAME', 'must'), fake(4, 'PRIORITY', 'must')];
    const should5 = [101, 102, 103, 104, 105].map((e) => ({ ...fake(e, 'BOUND', 'should'), confidence: 'exact' }));
    const sel = selectShown({ must: must4, should: should5 }, FOLD);
    ok(sel.must.length === 3, '全文必看封顶 3 席');
    ok(sel.should.length === 0, '必看占满 3 席时该看让位（全文 0），但不从卡上消失');
    ok(sel.compactMust.length === 1 && sel.compactMust[0].eid === 4, '第 4 条必看降为紧凑行（E 号不丢）');
    ok(sel.compactShould.length === 4 && sel.hiddenShould === 1, '该看折成紧凑行（上限 4），超出的如实计入 hidden');
    ok(showModeOf(sel, must4[0]) === 'full' && showModeOf(sel, must4[3]) === 'compact', 'showModeOf 与选择结果一致');
    ok(selectShown({ must: [], should: should5 }, FOLD).should.length === 3, '必看为 0 时该看占满 3 席');

    const focus = { eid: 9, name: 'focusSym', file: 'src/a.ts', line: 3, project: 'p', absPath: null, module: null };
    const dFold = {
      input: 'fold',
      intent: null,
      focus,
      others: [],
      alt: [],
      salience: { must: must4, should: should5, optional: [], unregistered: false },
      counts: { must: 4, should: 5, optional: 0 },
      ownCount: 9,
      neighborCount: 0,
      impact: null,
      chains: null,
      verify: { tests: [], asserts: 0, cmd: null },
      delivery: { mounted: false, annotated: 0, models: [] },
      unknowns: [],
      next: 'x',
    };
    const txt = renderPreflight(dFold, 2000);
    ok(/必看 4（全文 3 · 紧凑 1）/.test(txt), '表头如实报"全文 3 · 紧凑 1"');
    ok(txt.includes('其余必看1：E-4'), '紧凑必看带 E 号（能点开，不是丢弃）');
    ok(/该看 5（全文 0 · 紧凑 4——必看已占满 3 席/.test(txt), '该看被必看挤掉时说明原因，不让人以为"没有该看"');
    const fullLines = txt.split('\n').filter((l) => /^ {2}(E-\d+ )?(ORDER|BOUND|GUARD|FRAME|PRIORITY|VERSION|IDEMPOTENT|POLICY|M\d\d)/.test(l));
    ok(fullLines.length <= 3, `单卡"必看+该看"全文行 ≤3（实得 ${fullLines.length}）＝§8 噪声目标`);
    const txtAll = renderPreflight(dFold, 3000, { all: true });
    ok(!txtAll.includes('紧凑') && txtAll.includes('PRIORITY 规则4'), 'all=1 展开后没有折叠分区，第 4 条必看以全文出现（带陈述）');
  }

  // —— 事件账：每次调用记一条，带实际展示的 E 号与级别；不存源码正文
  const ev = db.prepare(`SELECT payload FROM events WHERE type = 'preflight.run' ORDER BY seq DESC LIMIT 1`).get();
  ok(!!ev, 'preflight.run 事件已入账');
  const p = JSON.parse(ev.payload);
  ok(typeof p.input === 'string' && p.focus > 0, '事件记了问了什么与焦点');
  ok(Array.isArray(p.shown) && p.shown.length > 0 && p.shown.every((s) => !!s.level), '事件记了实际展示的条目与级别');
  ok(!JSON.stringify(p).includes('items.sort'), '事件不存源码正文');
  ok(p.counts && p.counts.must >= 1, '事件记了分级计数（"送达了几条必看"可复算）');
  const evCount = db.prepare(`SELECT COUNT(*) c FROM events WHERE type='preflight.run'`).get().c;
  ok(evCount >= 5, `每次调用一条账，含"没落点"那次（当前 ${evCount} 条）`);

  // —— 卡 9：现场送达必须送**四件原样**（只报条数＝"不需调用就能看到"这句承诺是空的）
  //         ＋ 已 supersede（status=retired）的约束不再上卡（退场要退干净）
  {
    const aTs = join(root, 'src', 'a.ts');
    const before = readFileSync(aTs, 'utf8');
    writeFileSync(aTs, `${before}// @ctl M05 E-777001 入选排序 · codemap shell why E-777001 @ctl-end\n`, { flag: 'a' });
    writeFileSync(join(root, 'codemap.shell.json'), JSON.stringify({ 'codemap-shell': SHELL_PROTOCOL_VERSION, framework: frameworkHash(), files: [{ path: 'src/a.ts', models: 'auto', since: '2026-10-27' }] }, null, 2) + '\n', 'utf8');
    const dLive = preflightData(db, { query: 'alpha', project: 'fixture-pf' });
    const rLive = renderPreflight(dLive, 2200);
    ok(dLive.delivery.items.length >= 2, `现场取到了申报（${dLive.delivery.items.length} 条，含卡 8 留的示例行）`);
    const it = dLive.delivery.items.find((x) => x.id === 'E-777001');
    ok(!!it, 'items 里带着 ②E 号（同一行就能对上库里那条）');
    ok(it?.role === '入选排序' && it?.cmd === 'codemap shell why E-777001', `角色与 ④命令一起送达（实得 ${it?.role}／${it?.cmd}）`);
    ok(!('statement' in it), 'v3 不再把约束正文抄进注释/送达项（正文只在库里）');
    ok(rLive.includes('不需调用就能看到') && rLive.includes('E-777001') && rLive.includes('入选排序'), '卡上直接印出四件原样，不是"有 N 条"');
    writeFileSync(aTs, before, 'utf8');

    const dead = mkCons('retired-9', alpha, { kind: 'BOUND', statement: '这条已经作废了不该再出现', site: 'src/a.ts:1', status: 'retired' });
    ok(!!dead, '种了一条 retired 约束');
    const dRetired = preflightData(db, { query: 'alpha', project: 'fixture-pf' });
    const all = [...dRetired.salience.must, ...dRetired.salience.should, ...dRetired.salience.optional];
    ok(!all.some((x) => ('statement' in x ? x.statement ?? '' : '').includes('不该再出现')), 'retired 的约束不再当"该看/必看"送人');
    ok(!renderPreflight(dRetired, 2200).includes('不该再出现'), '卡面上完全看不到已作废那条');
  }

  db.close();

  // —— CLI 通路（库已关，子进程独占）：--budget 的值不能被当成正文词（K511 那类坑）
  const cli = spawnSync(
    process.execPath,
    [join(here, '..', 'dist', 'cli.js'), 'preflight', 'alpha', '--project', 'fixture-pf', '--budget', '900'],
    { cwd: root, encoding: 'utf8', env: { ...process.env, CODEMAP_PROJECT: root } },
  );
  const out = String(cli.stdout ?? '');
  ok(cli.status === 0, `CLI preflight 退出码应为 0（实际 ${cli.status}｜stderr=${String(cli.stderr ?? '').slice(0, 160)}）`);
  ok(out.includes('改前卡 ·') && out.includes('[budget '), 'CLI 出卡并带预算尾标');
  ok(!out.includes('没有落点'), 'CLI 把 "alpha" 当 query（没把 900 混进词里）');

  console.log(`✔ preflight smoke: ${passed} assertions · 必看①②③ / 该看⑤ / 可选⑧⑨ / own-neighbour 分账 / 小预算不截必看 / 未登记不写安全 / intent 只排序 / preflight.run 入账 / CLI 通 全通`);
} finally {
  if (db.open) db.close();
  // K511：Windows 上 sqlite 句柄释放有延迟，裸 rmSync 会撞 EBUSY 并盖掉 try 里的真错
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
  } catch (e) {
    console.error(`⚠ 清理临时目录失败（不影响断言结果）：${e?.message ?? e}`);
  }
}
