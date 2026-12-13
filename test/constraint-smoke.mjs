/**
 * 约束点冒烟（v5 P0）：抽取 → constraint 元素 → 卡片/链回答能看到"不能破的规则"。
 *
 * 三条硬要求（用户 2026-10-24）：
 *   1. 代码形态（排序/上限/版本/幂等）能落成约束；
 *   2. 注释里的"为什么"也能落成约束（最值钱的一类）；
 *   3. 类型声明（interface 的 `maxFiles?: number`）**不算**约束——宁缺毋滥。
 */
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from '../dist/store/db.js';
import { ElementService } from '../dist/core/elements.js';
import { extractProject } from '../dist/code/extract.js';
import { chainsOf, renderChains } from '../dist/core/chainview.js';
import { checkConstraints } from '../dist/core/constraint-status.js';
import { declareConstraint, verifyDeclared } from '../dist/core/declared.js';

const here = dirname(fileURLToPath(import.meta.url));
const fixture = join(here, 'fixture-constraint');
const dir = mkdtempSync(join(tmpdir(), 'codemap-constraint-'));
/** 把夹具拷进临时目录再抽：P1 的"现行核对"要读**当前文件**，不能改到仓里的夹具 */
const src = join(dir, 'src');
cpSync(fixture, src, { recursive: true });
const db = openDb(dir);
const svc = new ElementService(db);
let passed = 0;
const ok = (c, m) => {
  assert.ok(c, m);
  passed++;
};

try {
  // projects 行必须存在：约束元素要挂 project_id，P1 的核对靠 projects.root 找文件
  db.prepare('INSERT INTO projects (name, root, created_at) VALUES (?, ?, ?)').run(
    'fixture-constraint',
    src,
    new Date().toISOString(),
  );
  const st = extractProject(svc, db, 'fixture-constraint', src, {});
  ok(st.constraints >= 4, `至少 4 个约束点（得到 ${st.constraints}）`);

  // P0 名字解析（TS checker）：namespace 与别名导入的调用都要连上边
  const hasCall = (fromName, toName) =>
    !!db
      .prepare(
        `SELECT 1 FROM relations r JOIN elements s ON s.eid = r.src JOIN elements d ON d.eid = r.dst
         WHERE r.kind = 'calls' AND s.name = ? AND d.name = ? LIMIT 1`,
      )
      .get(fromName, toName);
  ok(hasCall('useNs', 'pickTop'), 'namespace 导入调用（sort.pickTop）应被解析成 calls 边');
  ok(hasCall('useAlias', 'pickTop'), '别名导入调用（top(...)）应解析到 pickTop，而不是按名字猜');
  ok(st.resolvedCalls > 0, `名字解析应新增 calls 边（得到 ${st.resolvedCalls}）`);

  const sym = (name) => svc.get(`fixture-constraint:symbol:sort.ts#${name}`).data;
  const kinds = (eid) => svc.get(eid).data.constraints.map((c) => c.kind);

  // 1) 排序：注释里的"必须先排序再截断" —— 注释类，且与代码里的 sort 合并成组合说明
  const pick = sym('pickTop');
  const pickKinds = kinds(pick.eid);
  ok(pickKinds.includes('ORDER'), `pickTop 有 ORDER（得到 ${pickKinds.join(',')}）`);
  const orderCons = pick.constraints.find((c) => c.kind === 'ORDER');
  ok(orderCons.statement.includes('排序'), `ORDER 原文含"排序"：${orderCons.statement}`);
  ok(orderCons.confidence === 'exact', 'ORDER 标 exact');
  ok(pickKinds.includes('BOUND'), `pickTop 有 BOUND（slice）`);

  // 2) 版本/幂等：代码形态
  const bumpKinds = kinds(sym('bump').eid);
  ok(bumpKinds.includes('VERSION'), `bump 有 VERSION（得到 ${bumpKinds.join(',')}）`);
  ok(bumpKinds.includes('IDEMPOTENT'), 'bump 有 IDEMPOTENT（INSERT OR IGNORE）');

  // 3) 类型声明不是约束（首跑实测最大一类假点）
  const optKinds = kinds(sym('Opts').eid);
  ok(optKinds.length === 0, `interface Opts 不应有约束（得到 ${optKinds.join(',')}）`);

  // 4) 不在链上的点，chains 也要能回答"这点对外提供什么保证"
  const rep = chainsOf(db, pick.eid);
  ok(rep.selfConstraints.some((c) => c.kind === 'ORDER'), 'chains 的 selfConstraints 带 ORDER');
  const text = renderChains({ eid: pick.eid, name: pick.name }, rep, 2000);
  ok(text.includes('对外提供的保证'), `chains 输出含"对外提供"段：${text.slice(0, 160)}`);

  // 4b) P2/P3 依赖假设：改 A（pickTop）会不会把 B（useTop）改坏——B 真把返回值取首项（usage 强证据）
  const a = rep.assumptions;
  ok(a.provided.some((p) => p.kind === 'ORDER'), `A 提供 ORDER 保证（得到 ${a.provided.map((p) => p.kind).join(',')}）`);
  const dep = a.dependents.find((d) => d.onName === 'useTop');
  ok(!!dep, `依赖方含 useTop（得到 ${a.dependents.map((d) => d.onName).join(',')}）`);
  ok(dep?.evidence === 'usage', `useTop 的证据应为 usage（得到 ${dep?.evidence}）`);
  ok(dep?.strength === 'strong', `usage 证据应为 strong（得到 ${dep?.strength}）`);
  ok(text.includes('可能在依赖这些保证'), `chains 输出含依赖段：${text.slice(0, 200)}`);

  // 4b-2) P3-2 间接一层：useTopIndirect 把结果传给 firstOf，firstOf 对参数取首项
  const depInd = a.dependents.find((d) => d.onName === 'useTopIndirect');
  ok(!!depInd, `依赖方含 useTopIndirect（得到 ${a.dependents.map((d) => d.onName).join(',')}）`);
  ok(depInd?.evidence === 'usage' && /firstOf/.test(depInd.why), `间接证据要点名 firstOf：${depInd?.why}`);

  // 4b-2b) P3-3 两跳：pickTop → viaOne → firstOf → xs[0]
  const depDeep = a.dependents.find((d) => d.onName === 'useTopDeep');
  ok(!!depDeep, `依赖方含 useTopDeep（得到 ${a.dependents.map((d) => d.onName).join(',')}）`);
  ok(depDeep?.evidence === 'usage' && /viaOne/.test(depDeep.why) && /firstOf/.test(depDeep.why), `两跳证据要串起 viaOne→firstOf：${depDeep?.why}`);

  // 4b-2c) P3-3 跨文件契约："调用方必须先…" → 调用方进入依赖清单（medium）
  const head = sym('headOf');
  const headRep = chainsOf(db, head.eid);
  const depHead = headRep.assumptions.dependents.find((d) => d.onName === 'useHead');
  ok(!!depHead, `契约依赖方含 useHead（得到 ${headRep.assumptions.dependents.map((d) => d.onName).join(',')}）`);
  ok(depHead?.evidence === 'contract' && depHead.strength === 'medium', `契约证据应为 contract/medium（得到 ${depHead?.evidence}/${depHead?.strength}）`);

  // 4b-2d) P4 契约核验：调用点实参 → 满足/不满足/无法判定
  const cks = headRep.contractChecks;
  ok(cks.some((c) => c.onName === 'useHeadEmpty' && c.verdict === 'violated'), `空数组应判不满足（得到 ${cks.map((c) => c.onName + ':' + c.verdict).join(',')}）`);
  ok(cks.some((c) => c.onName === 'useHeadOk' && c.verdict === 'satisfied'), `非空字面量应判满足（得到 ${cks.map((c) => c.onName + ':' + c.verdict).join(',')}）`);
  ok(cks.some((c) => c.onName === 'useHead' && c.verdict === 'unknown'), `函数入参应判无法判定（得到 ${cks.map((c) => c.onName + ':' + c.verdict).join(',')}）`);
  const headText = renderChains({ eid: head.eid, name: 'headOf' }, headRep, 2200);
  ok(headText.includes('契约核验') && headText.includes('不满足'), `chains 输出含契约核验：${headText.slice(0, 240)}`);
  // P5：违反调用点若被断言级测试覆盖，要能说"跑测试可证实/证伪"
  const bad = cks.find((c) => c.onName === 'useHeadEmpty');
  ok(!!bad?.coverage?.asserted?.length, `不满足的调用点应带断言级测试线索（得到 ${JSON.stringify(bad?.coverage)}）`);
  ok(headText.includes('跑测试可证实/证伪'), `渲染应给出"跑测试可证实/证伪"：${headText.slice(0, 320)}`);

  // 4b-3) P3-2 断言级覆盖：测试里 deepEqual 顺序断言 → tests_assert；仅引用不算
  const assertField = (eid) =>
    db.prepare("SELECT json_extract(value,'$') v FROM element_fields WHERE eid=? AND key='tests_assert'").get(eid)?.v;
  const asserted = assertField(orderCons.eid);
  ok(!!asserted && String(asserted).includes('check.mjs'), `ORDER 约束有断言级覆盖（得到 ${asserted}）`);

  // 4b-4) P6 声明 → 核验：声明能被抽取认出的（ok），与抽不出的（missing）
  const svcForDecl = new ElementService(db);
  const dOk = declareConstraint(svcForDecl, db, { eid: pick.eid, kind: 'ORDER', statement: '必须先排序再截断' });
  const dBad = declareConstraint(svcForDecl, db, { eid: pick.eid, kind: 'VERSION', statement: '写入要带版本号' });
  const dSame = declareConstraint(svcForDecl, db, { eid: pick.eid, kind: 'ORDER', statement: '必须先排序再截断' });
  ok(dOk.eid === dSame.eid, `重复声明应幂等（${dOk.eid} vs ${dSame.eid}）`);
  const vRep = verifyDeclared(db, pick.eid);
  const mOk = vRep.matches.find((m) => m.declaredEid === dOk.eid);
  const mBad = vRep.matches.find((m) => m.declaredEid === dBad.eid);
  ok(mOk?.status === 'ok', `ORDER 声明应被抽取认出（得到 ${mOk?.status}）`);
  ok(mBad?.status === 'missing', `VERSION 声明应 missing（得到 ${mBad?.status}）`);
  // 声明是意图，不是代码形态：状态核对必须报 unknown（不能拿代码形态去核声明，否则全是"形态已消失"）
  const chkDecl = checkConstraints(db, [dOk.eid]).get(dOk.eid);
  ok(chkDecl?.state === 'unknown' && /声明/.test(chkDecl.note ?? ''), `声明状态的核对应 unknown/声明（得到 ${chkDecl?.state} / ${chkDecl?.note}）`);

  // 4c) P2 意图区分：A 自己的状态只陈述、不打警告（"你改的正是这里"不算错）
  const verCons = sym('bump').constraints.find((c) => c.kind === 'VERSION');
  ok(!!verCons, 'bump 的 VERSION 约束存在');
  const p = join(src, 'sort.ts');
  const changedFile = readFileSync(p, 'utf8').replace("throw new Error('version_conflict')", "throw new Error('conflict')");
  writeFileSync(p, changedFile);
  const chkC = checkConstraints(db, [verCons.eid]).get(verCons.eid);
  ok(chkC?.state === 'changed', `改实现应 changed 而不是 stale（得到 ${chkC?.state}）`);
  const repC = chainsOf(db, sym('bump').eid);
  const textC = renderChains({ eid: sym('bump').eid, name: 'bump' }, repC, 2000);
  ok(textC.includes('实现已变'), `自身状态只陈述"实现已变"：${textC.slice(0, 200)}`);
  ok(!textC.includes('⚠'), `自身状态不打 ⚠：${textC.slice(0, 200)}`);
  writeFileSync(p, readFileSync(join(fixture, 'sort.ts')));

  // 5) P1 现行核对：形态在 → ok；把排序删掉（不重抽）→ 同一约束应报 stale
  const chk0 = checkConstraints(db, [orderCons.eid]).get(orderCons.eid);
  ok(chk0?.state === 'ok', `P1 现行核对：初始 ok（得到 ${chk0?.state}）`);
  const broken = readFileSync(p, 'utf8').replace(
    'const sorted = [...xs].sort((a, b) => a.localeCompare(b));',
    'const sorted = [...xs]; // 故意删掉排序（注释里的约束还在）',
  );
  writeFileSync(p, broken);
  const chk1 = checkConstraints(db, [orderCons.eid]).get(orderCons.eid);
  ok(chk1?.state === 'stale', `P1 现行核对：删掉排序后应 stale（得到 ${chk1?.state}）`);
  ok(!!chk1?.note, `stale 要带原因（得到 ${chk1?.note}）`);
  // 复原，避免影响后续幂等断言
  writeFileSync(p, readFileSync(join(fixture, 'sort.ts')));

  // 6) 幂等：同一库重跑不新增约束元素
  const before = db.prepare("SELECT COUNT(*) c FROM elements WHERE type='constraint'").get().c;
  extractProject(svc, db, 'fixture-constraint', src, { force: true });
  const after = db.prepare("SELECT COUNT(*) c FROM elements WHERE type='constraint'").get().c;
  ok(before === after, `重跑约束数不变（${before} → ${after}）`);

  console.log(`constraint-smoke: ${passed} 项通过`);
} finally {
  db.close?.();
  rmSync(dir, { recursive: true, force: true });
}
