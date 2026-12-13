/** 逻辑变更账本冒烟（step1）：声明必带 intent/touch；解析要显未命中；老账不许说"无越界"。 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../dist/store/db.js';
import { confirmPlan, createPlan, getChange, listChanges, paperDrift, renderPlan } from '../dist/core/logic.js';
import { groupChange, renderGroups } from '../dist/core/logic-group.js';
import { auditChange, renderAudit } from '../dist/core/logic-audit.js';
import { archiveChange } from '../dist/core/logic-archive.js';
import { gapReport } from '../dist/core/logic-gaps.js';
import { peekCommit } from '../dist/core/logic-peek.js';
import { adoptCommit } from '../dist/core/logic-retro.js';
import { diffUnits, normalizePaths, parseUnifiedDiff, saveScopeReport, scopeReport, unquoteGitPath } from '../dist/core/logic-diff.js';
import { hashBody, l0Slots, locateSymbol, semanticLevel } from '../dist/core/slots.js';
import { gateStaged, hookScript, installHook, stagedPaths } from '../dist/core/logic-gate.js';
import { importLedgerJson, writeLedgerJson } from '../dist/core/logic-ledger-json.js';

const root = mkdtempSync(join(tmpdir(), 'codemap-logic-'));
let passed = 0;
const ok = (cond, msg) => {
  assert.ok(cond, msg);
  passed++;
};

try {
  const db = openDb(root);
  try {
    const at = new Date().toISOString();

    // ---- 校验：没有声明就没有账 ----
    ok(!createPlan(db, { intent: '', touch: ['src/core'] }).ok, '缺 intent 必须拒绝');
    ok(!createPlan(db, { intent: '随便', touch: [] }).ok, '缺 touch 必须拒绝');

    // ---- 空库：声明全部未命中（不要假装对上了）----
    const r0 = createPlan(db, { intent: '空库', touch: ['src/core'] });
    ok(r0.ok, 'createPlan 成功');
    ok(r0.data.resolvedTouch[0].kind === 'unresolved', '空库 → unresolved');

    // ---- 造模块 + 符号 + 行区间，验证解析三态 ----
    const insEl = db.prepare(
      "INSERT INTO elements (ref,type,name,state,source,created_at,updated_at) VALUES (?,?,?,'active','extract',?,?)",
    );
    insEl.run('p:module:src/core', 'code_module', 'src/core', at, at);
    const modEid = db.prepare("SELECT eid FROM elements WHERE ref = 'p:module:src/core'").get().eid;
    insEl.run('p:module:src/mcp', 'code_module', 'src/mcp', at, at); // 不动清单要能解析，否则"未命中"会把它也算进去
    insEl.run('p:symbol:src/cli.ts#main', 'code_symbol', 'main', at, at);
    const symEid = db.prepare("SELECT eid FROM elements WHERE ref = 'p:symbol:src/cli.ts#main'").get().eid;
    db.prepare(
      'INSERT INTO code_locations (eid,path,lang,start_line,end_line,body_hash,module_eid,indexed_at) VALUES (?,?,?,?,?,NULL,?,?)',
    ).run(symEid, 'src/cli.ts', 'typescript', 76, 900, modEid, at);

    const r1 = createPlan(db, {
      intent: '三态解析',
      touch: ['src/core', 'src/cli.ts#main', 'nope/x.ts'],
      notTouch: ['src/mcp'],
      planBefore: '无页',
      planAfter: '有页',
      baseCommit: 'abc1234',
    });
    ok(r1.ok, '带声明创建成功');
    const kinds = r1.data.resolvedTouch.map((u) => u.kind);
    ok(kinds[0] === 'module', '模块名解析成 module');
    ok(kinds[1] === 'symbol', '文件#符号解析成 symbol');
    ok(kinds[2] === 'unresolved', '不存在的路径 → unresolved');
    ok(r1.data.resolvedTouch[1].units === 1, '符号声明展开 1 个单元');

    // ---- 列表：倒序、有声明 ----
    const list = listChanges(db, 10);
    ok(list.length === 2, '两条变更');
    ok(list[0].id > list[1].id, '列表倒序');
    ok(list[0].hasPlan === true, '新账 hasPlan=true');
    ok(list[0].declaredNotTouch.length === 1, '不动清单落库');

    // ---- 老账：v7 之前没有声明，界面只能说"未声明" ----
    db.prepare("INSERT INTO changes (at, source, intent, elements) VALUES (?, 'agent', '老账', '[]')").run(at);
    const legacy = listChanges(db, 10).find((c) => c.intent === '老账');
    ok(legacy && legacy.hasPlan === false, '老账 hasPlan=false');
    const legacyText = renderPlan(legacy);
    ok(legacyText.includes('未声明'), '老账渲染出「未声明」');
    ok(!/越界\s*0/.test(legacyText), '老账绝不能渲染成「越界 0」');

    // ---- 详情：不动清单也在，渲染计数对 ----
    const one = getChange(db, r1.data.id);
    ok(one.ok, '详情可取');
    ok(one.data.resolvedNotTouch.length === 1 && one.data.resolvedNotTouch[0].name === 'src/mcp', '不动清单解析');
    ok(one.data.planBefore === '无页' && one.data.baseCommit === 'abc1234', '预期与基准落库');
    const text = renderPlan(one.data);
    ok(text.includes('要动 3'), '渲染：要动 3');
    ok(text.includes('未命中 1'), '渲染：未命中 1');

    // ---- 详情：没有实测时不许给越界数字 ----
    ok(one.data.units.length === 0, 'step1 无实测单元');

    // ---- v14：提炼需求（原话保留）/ 模型 / uid / 账本 JSON 导入导出 ----
    const rAi = createPlan(db, {
      intent: '外发夹具',
      intentAi: '只改 A，不动 B（这句是提炼版）',
      aiModel: 'model-x',
      aiEffort: 'high',
      quote: '嗯我启动了 MCP，帮我改一下 A；别的别动',
      touch: ['src/core'],
    });
    ok(rAi.ok, '带提炼/模型的单能开');
    const ai = getChange(db, rAi.data.id);
    ok(ai.ok && ai.data.intentAi === '只改 A，不动 B（这句是提炼版）', 'intentAi 落库且原话不替代');
    ok(!!ai.data.quote.includes('启动了 MCP'), '原话仍逐字保留');
    ok(ai.data.aiModel === 'model-x' && ai.data.aiEffort === 'high', '模型与思考深度落库');
    ok(/^[0-9a-f-]{36}$/.test(ai.data.uid), '开单即有 uid（跨机去重靠它）');
    const aiText = renderPlan(ai.data);
    ok(aiText.includes('需求（提炼）') && aiText.includes('你说：') && aiText.includes('模型：model-x'), '终端渲染：提炼 + 原话 + 模型并存');

    const ex1 = writeLedgerJson(db, root, ai.data.id);
    ok(ex1.ok && existsSync(ex1.data.abs), '导出写盘成功');
    const doc = JSON.parse(readFileSync(ex1.data.abs, 'utf8'));
    ok(doc.schema === 'codemap.logic.v1' && doc.uid === ai.data.uid, 'JSON 带 schema 与同一个 uid');
    ok(doc.intentAi === '只改 A，不动 B（这句是提炼版）', '外发件带提炼版');
    ok(!doc.private, '默认不带原话（原话只留本机）');
    ok(doc.measured && Array.isArray(doc.measured.units), '实测段结构在（可为空）');
    const ex2 = writeLedgerJson(db, root, ai.data.id, { withQuote: true });
    ok(ex2.ok && JSON.parse(readFileSync(ex2.data.abs, 'utf8')).private.quote.includes('启动了 MCP'), '--with-quote 才带原话');

    // 换一台机器：另一个库按 uid 合进来，不撞 C-号、不重复
    const root2 = mkdtempSync(join(tmpdir(), 'codemap-import-'));
    const db2 = openDb(root2);
    try {
      const im = importLedgerJson(db2, root2, ex1.data.abs);
      ok(im.ok && im.data.existed === false && !!im.data.id, '新库能导入');
      const got2 = getChange(db2, im.data.id);
      ok(got2.ok && got2.data.intentAi === ai.data.intentAi && got2.data.aiModel === 'model-x', '导入保住提炼版与模型');
      ok(got2.data.uid === ai.data.uid, '导入保住 uid');
      const im2 = importLedgerJson(db2, root2, ex1.data.abs);
      ok(im2.ok && im2.data.existed === true && im2.data.id === im.data.id, '同 uid 再导入 → 跳过，不重复');
      db.prepare("UPDATE changes SET uid = NULL WHERE id = ?").run(r1.data.id);
      const ex3 = writeLedgerJson(db, root, r1.data.id);
      ok(ex3.ok && getChange(db, r1.data.id).data.uid.length === 36, '老行没 uid → 导出时补一个并写回');
    } finally {
      db2.close();
      rmSync(root2, { recursive: true, force: true });
    }

    // ---- step2 机械层：路径 / 引号 / 归属 ----
    ok(unquoteGitPath('"b/docs/\\345\\217\\230.md"') === 'b/docs/变.md', '解 git 的八进制引号路径');
    ok(unquoteGitPath('b/src/a.ts') === 'b/src/a.ts', '普通路径原样返回');
    const nf = normalizePaths(
      [
        { path: 'sub/src/a.ts', oldPath: null, status: 'modified', outside: false, hunks: [] },
        { path: 'other/b.ts', oldPath: null, status: 'modified', outside: false, hunks: [] },
      ],
      'sub/',
    );
    ok(nf[0].path === 'src/a.ts' && nf[0].outside === false, '剥掉仓库前缀（否则全部声明都"没动"）');
    ok(nf[1].outside === true, '项目外文件标 outside，不静默丢');

    ok(parseUnifiedDiff('').length === 0, '空 diff → 无文件');
    const parsed = parseUnifiedDiff(
      [
        'diff --git a/src/core/x.ts b/src/core/x.ts',
        '--- a/src/core/x.ts',
        '+++ b/src/core/x.ts',
        '@@ -19,0 +22,2 @@',
        '+a',
        '+b',
        '',
      ].join('\n'),
    );
    ok(parsed.length === 1, '解析出 1 个文件');
    ok(parsed[0].hunks[0].newStart === 22 && parsed[0].hunks[0].lines.filter((l) => l.op === '+').length === 2, 'hunk 行号与增行');

    // 外层 10-40、内层 20-25：第 22 行只算内层，第 36 行算外层（一 hunk 多单元不许重复计数）
    insEl.run('p:symbol:src/core/x.ts#outer', 'code_symbol', 'outer', at, at);
    insEl.run('p:symbol:src/core/x.ts#inner', 'code_symbol', 'inner', at, at);
    const outerEid = db.prepare("SELECT eid FROM elements WHERE ref = 'p:symbol:src/core/x.ts#outer'").get().eid;
    const innerEid = db.prepare("SELECT eid FROM elements WHERE ref = 'p:symbol:src/core/x.ts#inner'").get().eid;
    const locIns = db.prepare(
      'INSERT INTO code_locations (eid,path,lang,start_line,end_line,body_hash,module_eid,indexed_at) VALUES (?,?,?,?,?,NULL,NULL,?)',
    );
    locIns.run(outerEid, 'src/core/x.ts', 'typescript', 10, 40, at);
    locIns.run(innerEid, 'src/core/x.ts', 'typescript', 20, 25, at);

    const units = diffUnits(
      db,
      root,
      parseUnifiedDiff(
        [
          'diff --git a/src/core/x.ts b/src/core/x.ts',
          '--- a/src/core/x.ts',
          '+++ b/src/core/x.ts',
          '@@ -19,0 +22,2 @@',
          '+a',
          '+b',
          '@@ -34,0 +36,1 @@',
          '+c',
          '',
        ].join('\n'),
      ),
      'HEAD',
    );
    ok(units.length === 2, '两个 hunk、内外两层 → 两个单元');
    const byUnit = Object.fromEntries(units.map((u) => [u.name, u]));
    ok(byUnit.inner?.added === 2, '内层单元 2 行（取最内层归属）');
    ok(byUnit.outer?.added === 1, '外层单元 1 行（不重复计入内层那两行）');

    // ---- step2：越界 = 实测单元 − 声明单元（集合减法，不是"看着像没动别的"）----
    const sc = scopeReport(db, units, { touch: ['src/mcp'], notTouch: ['src/core/x.ts#inner'] }, 'HEAD', 'work');
    ok(sc.stat.units === 2 && sc.stat.oos === 2, '声明 src/mcp → 两个单元都越界');
    ok(sc.units.find((u) => u.name === 'inner')?.inNotTouch === true, '撞不动清单单独标出来');
    ok(sc.declaredUntouched.length === 1 && sc.declaredUntouched[0] === 'src/mcp', '声明了却没动要列名');
    const sc2 = scopeReport(db, units, { touch: ['src/core'], notTouch: [] }, 'HEAD', 'work');
    ok(sc2.stat.oos === 0 && sc2.stat.units === 2, '声明 src/core 模块 → 全覆盖');

    // ---- step3：六槽位（一句逻辑＝一条断言）----
    const six = l0Slots(
      [
        'export function pick(items: string[], limit: number): string[] {',
        '  if (!items.length) return [];',
        '  if (limit <= 0) throw new Error("bad");',
        '  return items.slice(0, limit).sort();',
        '}',
      ].join('\n'),
      { unit: 'pick', doc: '/** 取前 N 条并排序 */' },
    );
    ok(six.length === 6 && six.map((s) => s.slot).join(',') === 'purpose,input,output,guard,depends,invariant', '六格齐全且有固定顺序');
    const pick = Object.fromEntries(six.map((s) => [s.slot, s.text]));
    ok(pick.purpose.includes('取前 N 条'), 'purpose 取注释首句');
    ok(pick.input.includes('items') && pick.input.includes('limit'), 'input 报形参');
    ok(pick.guard.includes('!items.length'), 'guard 报条件原文（不是"早退 2 处"这种计数）');
    ok(pick.invariant.includes('排序'), 'invariant 认到排序');

    // 单行常量：值本身就是逻辑，必须报出来（否则 28→29 会被判成纯重构）
    const kv = l0Slots("const EXTRACTOR_VERSION = '29';", { unit: 'EXTRACTOR_VERSION' });
    ok(kv.find((s) => s.slot === 'output').text.includes("'29'"), '常量单元 output 报值');

    // 语义等级：动了 guard 就是行为变，六格全同就是纯重构
    ok(semanticLevel([]) === 'refactor', '没动槽 → refactor');
    ok(semanticLevel(['guard']) === 'behavior', 'guard 变 → behavior');
    ok(semanticLevel(['input']) === 'contract', 'input 变 → contract');
    ok(semanticLevel(['depends']) === 'dependency', '只动 depends → dependency');

    // 定义 vs 调用：调用行不能当成函数定义（否则"原来"会取到一段调用语）
    const src = ['function outer() {', '  pick(items, 3);', '}', 'function pick(a: number) {', '  return a;', '}'].join('\n');
    const got = locateSymbol(src, 'pick');
    ok(got && got.start === 4 && got.end === 6, '同名调用点不许覆盖定义点');
    ok(locateSymbol(src, 'nope') === null, '找不到就返回 null（不许退化成整个文件）');

    // 返回类型里带花括号（`): R | { error: string } {`）不能把类型字面量当函数体
    const retType = [
      'export function g(',
      '  a: number,',
      '  o: { x?: string },',
      '): { ok: true; n: number } | { error: string } {',
      '  if (!a) return { error: "x" };',
      '  return { ok: true, n: a * 2 };',
      '}',
    ].join('\n');
    const g2 = locateSymbol(retType, 'g');
    ok(g2 && g2.start === 1 && g2.end === 7, '返回类型里的 {…} 不算函数体（否则区间只剩签名几行）');

    // 形参里的默认对象不能提前结束函数体
    const withDefault = ['function f(a: number, o: { x: number } = { x: 1 }) {', '  return a;', '}'].join('\n');
    ok(locateSymbol(withDefault, 'f')?.end === 3, '默认对象参数不误判函数边界');

    // 同一 body_hash 命中缓存后不再重算；改了引擎版本要能失效
    ok(hashBody('a\nb\nc', 1, 3) === hashBody('a\nb\nc', 1, 3), '同区间哈希稳定');
    ok(hashBody('a', 1, 1)?.startsWith('w:') === true, '单行哈希带 w: 弱证据前缀');

    // ---- step4：纸面先行（故事可拆 + 确认即冻结）----
    const r3 = createPlan(db, {
      intent: '纸面先行',
      touch: [],
      stories: [
        { key: 'A', title: '核心', claim: '原来不校验，现在先校验再写库', touch: ['src/core'], notTouch: ['src/mcp'] },
        { key: 'B', title: '外壳', touch: ['other/y.ts'] },
      ],
      claims: [{ story: 'A', path: 'src/core/x.ts', unit: 'inner', slot: 'guard', text: '参数不合法就直接返回，不写库' }],
    });
    ok(r3.ok, '多故事纸面可落库');
    const ch3 = getChange(db, r3.data.id).data;
    ok(ch3.stories.length === 2, '两条故事各自落库');
    ok(ch3.declaredTouch.includes('src/core') && ch3.declaredTouch.includes('other/y.ts'), '故事里的 touch 并进整单口径');
    ok(ch3.declaredNotTouch.includes('src/mcp'), '故事里的 notTouch 也要并进整单（否则"撞不动"永远报不出来）');
    ok(ch3.claims.length === 1 && ch3.claims[0].slot === 'guard', '单元级断言带槽位');
    ok(!confirmPlan(db, 99999).ok, '不存在的变更不能确认');

    const cf = confirmPlan(db, r3.data.id);
    ok(cf.ok, '确认成功');
    ok(/^[0-9a-f]{16}$/.test(cf.data.frozenHash), '冻结哈希 16 位');
    ok(getChange(db, r3.data.id).data.status === 'confirmed', '状态落到 confirmed');
    ok(!confirmPlan(db, r3.data.id).ok, '已冻结的纸面不许二次确认（要改就新开一张）');

    // 冻结后改一个字 → 哈希对不上，必须报「纸面被改过」
    ok(getChange(db, r3.data.id).data.frozenIntact === true, '冻结后立刻校验：一致');
    db.prepare("UPDATE change_stories SET title = '偷偷改过' WHERE change_id = ? AND key = 'A'").run(r3.data.id);
    ok(paperDrift(db, r3.data.id).intact === false, '改了故事标题 → 哈希不符');
    ok(getChange(db, r3.data.id).data.frozenIntact === false, 'getChange 也要报出来');

    // ---- step4：故事分组（故事来自声明，不来自调用图）----
    const split = parseUnifiedDiff(
      [
        'diff --git a/src/core/x.ts b/src/core/x.ts',
        '--- a/src/core/x.ts',
        '+++ b/src/core/x.ts',
        '@@ -19,0 +22,2 @@',
        '+a',
        '+b',
        'diff --git a/other/y.ts b/other/y.ts',
        '--- a/other/y.ts',
        '+++ b/other/y.ts',
        '@@ -1,0 +2,1 @@',
        '+z',
        '',
      ].join('\n'),
    );
    const splitUnits = diffUnits(db, root, normalizePaths(split, ''), 'HEAD');
    saveScopeReport(db, r3.data.id, scopeReport(db, splitUnits, { touch: [], notTouch: [] }, 'HEAD', 'work'), null);
    const rep = groupChange(db, root, getChange(db, r3.data.id).data);
    ok(rep.stories.length === 2, '两条故事都在');
    ok(rep.stories[0].units.every((u) => u.path === 'src/core/x.ts'), 'src/core 的单元归故事 A');
    ok(rep.stories[1].units.every((u) => u.path === 'other/y.ts'), 'other/y.ts 的单元归故事 B');
    ok(rep.unassigned.length === 0, '全部命中声明 → 没有未归属');
    ok(rep.totals.units === splitUnits.length, '总账单元数＝实测单元数（不重复也不漏）');

    // 声明外：纸面里没有的路径必须落进"未归属"，这是真越界
    const r4 = createPlan(db, { intent: '只声明核心', touch: [], stories: [{ key: 'A', title: '核心', touch: ['src/core'] }] });
    saveScopeReport(db, r4.data.id, scopeReport(db, splitUnits, { touch: ['src/core'], notTouch: [] }, 'HEAD', 'work'), null);
    const rep2 = groupChange(db, root, getChange(db, r4.data.id).data);
    ok(rep2.unassigned.length === 1 && rep2.unassigned[0].path === 'other/y.ts', '纸面外路径 → 未归属 1 个');
    ok(rep2.unassigned[0].outOfScope === true, '未归属且声明外，两个口径都说清');
    ok(renderGroups(rep2).includes('未归属'), '终端渲染要写出未归属');

    // 非代码文件不拿整段文本算六格（.md 没有逻辑单元，算出来只会是"全同"的假结论）
    const mdDiff = parseUnifiedDiff(
      ['diff --git a/docs/a.md b/docs/a.md', '--- a/docs/a.md', '+++ b/docs/a.md', '@@ -1,0 +2,1 @@', '+x', ''].join('\n'),
    );
    const mdUnits = diffUnits(db, root, normalizePaths(mdDiff, ''), 'HEAD');
    ok(mdUnits.length === 1 && mdUnits[0].kind === 'non-code', '.md 记 non-code：不算单元、不算六格');
    ok(/不计逻辑单元/.test(mdUnits[0].why), '要说清为什么（不是默默丢）');
    const r5 = createPlan(db, { intent: '只改文档', touch: [], stories: [{ key: 'A', title: '文档', touch: ['docs/a.md'] }] });
    saveScopeReport(db, r5.data.id, scopeReport(db, mdUnits, { touch: ['docs/a.md'], notTouch: [] }, 'HEAD', 'work'), null);
    const rep3 = groupChange(db, root, getChange(db, r5.data.id).data);
    ok(rep3.stories.every((b) => b.units.length === 0), '.md 不进任何故事：它不是逻辑单元');
    ok(rep3.others.length === 1 && rep3.others[0].path === 'docs/a.md', '.md 单独记成"非代码文件"，不丢');
    ok(rep3.totals.units === 0 && rep3.totals.others === 1, '单元数不含 md；非代码数单列');
    ok(rep3.totals.oos === 0, '没写过的 md 不算"越了声明"');

    // ---- v13：账本按项目分开 ----
    const pr = createPlan(db, { intent: '项目42的账', touch: ['src/core'] }, 42);
    ok(pr.ok && getChange(db, pr.data.id).data.projectId === 42, 'projectId 落库并读得回来');
    const only42 = listChanges(db, 20, 42);
    ok(only42.length === 1 && only42[0].id === pr.data.id, '按项目筛只剩这一条');
    ok(!listChanges(db, 20, 43).some((c) => c.id === pr.data.id), '别的项目看不到它');
    ok(listChanges(db, 20).some((c) => c.id === pr.data.id), '不传项目＝全量，老调用不破');

    // ---- 取不存在的变更 ----
    ok(!getChange(db, 99999).ok, '不存在的 C-号返回 not_found');
  } finally {
    db.close();
  }

  // ---- step5 回审：纸面逐条对实测（需要一个真 git 仓＋行区间索引）----
  auditFixture();
  // ---- step11 提交闸：没账不许提交 / 有账放行 / 钩子只拦本目录 ----
  gateFixture();
  console.log(`✔ logic smoke: ${passed} assertions`);
} finally {
  rmSync(root, { recursive: true, force: true });
}

/** 回审的四种结论各跑一遍：兑现 / 落空 / 无断言 / 没签字。夹具自成一体，不碰外面的库。 */
function auditFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'codemap-audit-'));
  const git = (...a) =>
    execFileSync('git', a, {
      cwd: dir,
      encoding: 'utf8',
      env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' },
    });
  try {
    mkdirSync(join(dir, 'src'), { recursive: true });
    writeFileSync(
      join(dir, 'src/f.ts'),
      ['export function f(a: string) {', '  if (!a) throw new Error("empty");', '  return a.length;', '}', '', 'export function h(n: number) {', '  return n * 2;', '}', ''].join('\n'),
    );
    git('init', '-q');
    git('add', 'src/f.ts');
    git('commit', '-q', '-m', 'base');
    const base = git('rev-parse', 'HEAD').trim();

    const db = openDb(dir);
    try {
      // 行区间索引：真项目由 extract 建，这里手插，省掉整条抽取链
      const at = new Date().toISOString();
      const insEl = db.prepare("INSERT INTO elements (ref,type,name,state,source,created_at,updated_at) VALUES (?,?,?,'active','extract',?,?)");
      insEl.run('p:module:src', 'code_module', 'src', at, at);
      const modEid = db.prepare("SELECT eid FROM elements WHERE ref='p:module:src'").get().eid;
      const loc = db.prepare('INSERT INTO code_locations (eid,path,lang,start_line,end_line,body_hash,module_eid,indexed_at) VALUES (?,?,?,?,?,NULL,?,?)');
      for (const [name, s, e] of [['f', 1, 4], ['h', 6, 8]]) {
        insEl.run(`p:symbol:src/f.ts#${name}`, 'code_symbol', name, at, at);
        const eid = db.prepare('SELECT eid FROM elements WHERE ref=?').get(`p:symbol:src/f.ts#${name}`).eid;
        loc.run(eid, 'src/f.ts', 'typescript', s, e, modEid, at);
      }

      writeFileSync(
        join(dir, 'src/f.ts'),
        [
          'export function f(a: string) {',
          '  if (!a) throw new Error("empty");',
          '  if (a.length > 99) throw new Error("too long");',
          '  return a.length;',
          '}',
          '',
          'export function h(n: number) {',
          '  return Math.abs(n) * 2;',
          '}',
          '',
        ].join('\n'),
      );
      const units = diffUnits(db, dir, normalizePaths(parseUnifiedDiff(git('diff', '--unified=0', '--no-color')), ''), 'work');
      ok(units.some((u) => u.name === 'f') && units.some((u) => u.name === 'h'), '夹具：两个函数各成一个单元');
      // 同一符号不许出两行（改代码 + 只改注释会被合成一行；否则列表 71 / 归组 70 永远对不上）
      ok(new Set(units.map((u) => `${u.path}#${u.name ?? ''}`)).size === units.length, '同一符号不出两行：合并计数在源头做');

      const mk = (claims) => {
        const r = createPlan(db, { intent: '回审夹具', touch: ['src/f.ts'], baseCommit: base, stories: [{ key: 'A', title: '守卫', touch: ['src/f.ts'] }], claims });
        ok(r.ok, '夹具建单成功');
        confirmPlan(db, r.data.id);
        saveScopeReport(db, r.data.id, scopeReport(db, units, { touch: ['src/f.ts'], notTouch: [] }, base, 'work'), null);
        return r.data.id;
      };

      // ① 声明 f 的 guard（真变了）→ 兑现；h 变了但没声明 → 未声明变化
      const a1 = auditChange(db, dir, getChange(db, mk([{ story: 'A', path: 'src/f.ts', unit: 'f', slot: 'guard', text: '多一条长度校验' }])).data);
      ok(a1.totals.kept === 1 && a1.totals.missed === 0, '声明改 guard 且真改了 → 兑现');
      ok(a1.unclaimed.length === 1 && a1.unclaimed[0].unit === 'h', 'h 语义变了却没声明 → 进未声明变化');
      ok(a1.verdict === 'review', '有未声明变化 → 只能"要看一眼"，不给通过');

      // ② 声明 f 的 output（其实没变）→ 落空、不能交差
      const a2 = auditChange(db, dir, getChange(db, mk([{ story: 'A', path: 'src/f.ts', unit: 'f', slot: 'output', text: '返回值改了' }])).data);
      ok(a2.totals.missed === 1 && a2.verdict === 'blocked', '声明改 output 但没改 → 落空、不能交差');
      ok(/落空/.test(renderAudit(a2)) && /不能交差/.test(renderAudit(a2)), '终端渲染要把落空与结论写出来');

      // ③ 一条断言都没有 → 不给通过
      const a3 = auditChange(db, dir, getChange(db, mk([])).data);
      ok(a3.verdict === 'review' && /没有单元级断言/.test(a3.reason), '没断言 → 要说清"逐条对照不了"');

      // ④ 没签字的纸面 → 只当参考
      const r4 = createPlan(db, { intent: '没签字', touch: ['src/f.ts'], baseCommit: base, claims: [{ path: 'src/f.ts', unit: 'f', slot: 'guard', text: 'x' }] });
      saveScopeReport(db, r4.data.id, scopeReport(db, units, { touch: ['src/f.ts'], notTouch: [] }, base, 'work'), null);
      const a4 = auditChange(db, dir, getChange(db, r4.data.id).data);
      ok(a4.verdict === 'review' && /没签过字/.test(a4.reason), '没签字的纸面不能当验收');

      // ⑤ 老纸面整单 notTouch 是空的 → 读时用故事的并集补齐（不改库）
      const r5 = createPlan(db, { intent: '老纸面', touch: ['src/f.ts'], stories: [{ key: 'A', title: '甲', touch: ['src/f.ts'], notTouch: ['src/core/logic-group.ts'] }] });
      db.prepare("UPDATE changes SET declared_not_touch = '[]' WHERE id = ?").run(r5.data.id);
      ok(getChange(db, r5.data.id).data.declaredNotTouch.includes('src/core/logic-group.ts'), '老纸面：notTouch 读时从故事补齐');
      ok(JSON.parse(db.prepare('SELECT declared_not_touch FROM changes WHERE id = ?').get(r5.data.id).declared_not_touch).length === 0, '补齐只在读时，库里不动');

      // ⑥ 归档：没签字 / 回审没过 都要拦；过关的才提交，并把 sha 记回账本
      const r6 = createPlan(db, { intent: '未签', touch: ['src/f.ts'], baseCommit: base });
      ok(archiveChange(db, dir, getChange(db, r6.data.id).data, { dryRun: true }).reason === 'unsigned', '没签字的纸面不许归档');
      const blockedId = mk([{ story: 'A', path: 'src/f.ts', unit: 'f', slot: 'output', text: '返回值改了' }]);
      ok(archiveChange(db, dir, getChange(db, blockedId).data, { dryRun: true }).reason === 'blocked', '回审落空 → 归档直接拦下');
      const okId = mk([
        { story: 'A', path: 'src/f.ts', unit: 'f', slot: 'guard', text: '多一条长度校验' },
        { story: 'A', path: 'src/f.ts', unit: 'h', slot: 'output', text: '取绝对值' },
      ]);
      const preview = archiveChange(db, dir, getChange(db, okId).data, { dryRun: true });
      ok(preview.ok && preview.files.length === 2, '声明对上实测 → 可归档（代码文件 + 账本 JSON）');
      ok(preview.files.some((f) => /docs\/logic\/C-\d+\.json$/.test(f)), '预览里就有账本 JSON');
      const real = archiveChange(db, dir, getChange(db, okId).data);
      ok(real.ok && !!real.sha, '真归档拿到 sha');
      ok(getChange(db, okId).data.commitSha === real.sha, '归档后账本记下 sha');
      ok(existsSync(join(dir, 'docs', 'logic', `C-${String(okId).padStart(3, '0')}.json`)), '归档把账本 JSON 写进仓里');
      ok(git('show', '--name-only', '--format=', 'HEAD').includes('docs/logic/'), '账本 JSON 与代码在同一条提交里');

      // ⑦ 缺口：git 里有、账本里没有的提交，要能数出来（否则页面显得比实际干净）
      const g = gapReport(db, dir);
      ok(g.total === 2, '夹具两条提交都算本项目（base + 归档）');
      ok(g.declared === 1 && g.adopted === 0, '只有归档那条算"声明入账"');
      ok(g.codeCount === 1 && g.code[0].codeFiles.includes('src/f.ts'), '缺的那条动过代码 → 点出来');

      // ⑧ 追认：没入账的提交也能现场算出"改了什么"（不入账、不给验收）
      const pk = peekCommit(db, dir, real.sha);
      ok(!('error' in pk) && pk.totals.units >= 1, 'peek 能给没入账的提交算实测');
      ok(!('error' in pk) && !!pk.parent, 'peek 要说清从哪条到哪条（父提交）');
      ok(!('error' in pk) && pk.totals.units === pk.units.length, 'peek 的单元数与列表同源（不虚高）');
      ok(!('error' in pk) && pk.units.every((u) => !/\.(md|json)$/i.test(u.path)), 'peek 不把 .md/.json 当逻辑单元');
      ok('error' in peekCommit(db, dir, 'not-a-sha'), '非 sha 一律拒绝，不去猜');

      // ⑨ 追认单：补进账，但只能算"追认"，不能算"声明过"；结论永远不给验收
      const retro = adoptCommit(db, dir, base, '事后追认 base');
      ok(retro.ok && !!retro.id, '能把没入账的提交记成追认单');
      const rc = getChange(db, retro.id);
      ok(rc.data.retro === true, '追认单要带 retro 标记');
      ok(rc.data.baseCommit === null, '根提交没有父：base 就空着，不写 `xxx^`');
      const ra = auditChange(db, dir, rc.data);
      ok(ra.verdict === 'review' && /追认/.test(ra.reason), '追认单永远"要看一眼"，不给可交差');
      ok(ra.unclaimed.length === 0, '追认单不报"未写进纸面"——它本来就没有纸面');
      ok(archiveChange(db, dir, rc.data, { dryRun: true }).reason === 'retro', '追认单不许当声明去归档');
      const g2 = gapReport(db, dir);
      ok(g2.adopted === 1 && g2.missing === 0 && g2.declared === 1, '追认后缺口归零，但"声明"仍是 1 —— 追认不冒充声明');
      ok(!adoptCommit(db, dir, base, '再来一次').ok, '同一条提交不重复记');
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** 提交闸：暂存区有代码就得有对得上的账。夹具自成一体。 */
function gateFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'codemap-gate-'));
  const git = (...a) =>
    execFileSync('git', a, {
      cwd: dir,
      encoding: 'utf8',
      env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' },
    });
  try {
    mkdirSync(join(dir, 'src'), { recursive: true });
    writeFileSync(join(dir, 'src/a.ts'), 'export const a = 1;\n');
    writeFileSync(join(dir, 'README.md'), '# x\n');
    git('init', '-q');
    git('add', 'src/a.ts', 'README.md');
    git('commit', '-q', '-m', 'base');
    const head = git('rev-parse', 'HEAD').trim();

    const db = openDb(dir);
    try {
      // 空暂存区：放行，且说清"没东西要提交"（不是"只改文档"）
      ok(gateStaged(db, dir).reason === 'empty', '空暂存区=放行，理由 empty');

      // 只暂存 md：不算代码，放行
      writeFileSync(join(dir, 'README.md'), '# y\n');
      git('add', 'README.md');
      ok(gateStaged(db, dir).reason === 'docs_only', '只改文档：放行');
      ok(stagedPaths(dir).includes('README.md'), 'stagedPaths 读得到暂存区');

      // 暂存代码但没账：拦
      writeFileSync(join(dir, 'src/a.ts'), 'export const a = 2;\n');
      git('add', 'src/a.ts');
      const blocked = gateStaged(db, dir);
      ok(!blocked.ok && blocked.reason === 'no_record', '有代码没账：拦');
      ok(blocked.code.length === 1 && blocked.code[0] === 'src/a.ts', '拦的时候要说清是哪个文件');

      // 建一张 base=HEAD 的单、把它覆盖住：放行
      const p = createPlan(db, { intent: '闸夹具', touch: ['src/a.ts'], baseCommit: head, stories: [{ key: 'A', title: '改 a', touch: ['src/a.ts'] }] });
      ok(p.ok, '夹具建单');
      db.prepare(
        "INSERT INTO change_units (change_id, path, unit, kind, lines_added, lines_removed, at) VALUES (?,?,?,'modified',1,1,?)",
      ).run(p.data.id, 'src/a.ts', 'a', new Date().toISOString());
      const covered = gateStaged(db, dir);
      ok(covered.ok && covered.reason === 'covered' && covered.changeId === p.data.id, '有账覆盖：放行');

      // base 对不上当前 HEAD 的单子不算数（否则拿旧单放行）
      db.prepare('UPDATE changes SET base_commit = ? WHERE id = ?').run('0000000000000000000000000000000000000000', p.data.id);
      ok(gateStaged(db, dir).reason === 'no_record', 'base 对不上 HEAD：不认这条单');

      // 钩子：装两遍幂等，只拦本项目目录
      const h1 = installHook(dir);
      ok(h1.ok && /pre-commit$/.test(h1.path), '装得上钩子');
      const body1 = readFileSafe(h1.path);
      installHook(dir);
      const body2 = readFileSafe(h1.path);
      ok(body1 === body2, '重复安装幂等（不会叠两段）');
      ok(hookScript('dsh-CodeMap-MCP').includes('*"dsh-CodeMap-MCP/"*'), '钩子只匹配本项目路径前缀');
      ok(!hookScript('dsh-CodeMap-MCP').includes('git add .'), '钩子不碰别人的暂存区');
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function readFileSafe(p) {
  return readFileSync(p, 'utf8');
}
