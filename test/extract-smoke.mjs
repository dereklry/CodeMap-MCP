/** 抽取器冒烟：模块/符号/contains/imports 边/证据/确定性。 */
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from '../dist/store/db.js';
import { ElementService } from '../dist/core/elements.js';
import { extractProject } from '../dist/code/extract.js';
import { chainsOf } from '../dist/core/chainview.js';

const here = dirname(fileURLToPath(import.meta.url));
const fixture = join(here, 'fixture');
const dir = mkdtempSync(join(tmpdir(), 'codemap-extract-'));
const db = openDb(dir);
const svc = new ElementService(db);
let passed = 0;
const ok = (c, m) => {
  assert.ok(c, m);
  passed++;
};

try {
  // 编号回链的种子：库里真实存在 constraint:P3 / :D5（R99 故意没有），样本见 test/fixture/why.ts
  for (const ref of ['constraint:P3', 'constraint:D5']) {
    svc.upsert({ type: 'concept', ref, name: ref.slice('constraint:'.length), authorKind: 'agent', origin: 'ai', fields: { kind: { value: 'decision' } } });
  }

  const st1 = extractProject(svc, db, 'fixture', fixture, {});
  ok(st1.files === 4, `4 个源文件（得到 ${st1.files}）`);
  ok(st1.modules === 2, `2 个模块（. 与 sub，得到 ${st1.modules}）`);
  ok(st1.symbols >= 5, `符号 ≥5（得到 ${st1.symbols}）`);

  // ---- 档 2：注释入库（原文照抄）＋编号回链（只认标注式，假形态一律不连）----
  const symOf = (name) => svc.get(`fixture:symbol:why.ts#${name}`).data;
  const docOf = (name) => symOf(name)?.fields.find((f) => f.key === 'doc')?.value ?? '';
  const linksOf = (name) =>
    db
      .prepare(`SELECT d.ref FROM relations r JOIN elements d ON d.eid = r.dst WHERE r.src = ? AND r.kind = 'references'`)
      .all(symOf(name).eid)
      .map((x) => x.ref);
  ok(docOf('realRef') === '事件批次（P3）：一次抽取＝一条摘要', `doc＝注释原文（得到 ${JSON.stringify(docOf('realRef'))}）`);
  ok(linksOf('realRef').includes('constraint:P3'), '标注式引用（P3）连上边');
  const linkStatus = db
    .prepare(
      `SELECT r.status FROM relations r JOIN elements d ON d.eid = r.dst
       WHERE r.kind = 'references' AND r.provenance = 'auto' AND d.ref LIKE 'constraint:%' LIMIT 1`,
    )
    .get()?.status;
  ok(linkStatus === 'pending', `回链＝候选（pending），不是事实（得到 ${linkStatus}）`);
  for (const bad of ['backtickEnum', 'quotedInBrackets', 'markdownTable', 'twoTokens']) {
    ok(linksOf(bad).length === 0, `假形态不连边：${bad}（得到 ${linksOf(bad).join(' ')}）`);
  }
  ok(linksOf('missingAnchor').length === 0, '库里查无此号不连边');
  ok(st1.anchorMiss.some((m) => m.token === 'R99'), `未登记编号进 anchor_miss（得到 ${JSON.stringify(st1.anchorMiss.map((m) => m.token))}）`);
  ok(st1.docSymbols >= 6, `抽到注释的符号数 ≥6（得到 ${st1.docSymbols}）`);
  ok(st1.docModules >= 1, `抽到文件头注释的模块数 ≥1（得到 ${st1.docModules}）`);

  // ---- v3：终点驱动反向成链（样本见 test/fixture/chain.ts）----
  ok(st1.flows >= 1, `fixture 里至少成一条链（得到 ${st1.flows}）`);
  ok(st1.parseFailed === 0, `没有文件解析失败（得到 ${st1.parseFailed}）`);
  // ref 里的非法字符会被规范化（fixture:key → fixture_key），所以按形状查、不硬编码
  const flowRow = db
    .prepare("SELECT eid, ref FROM elements WHERE ref LIKE 'fixture:flow:storage:%' AND deleted_at IS NULL LIMIT 1")
    .get();
  ok(flowRow, 'storage 终点成链，ref 形如 <项目>:flow:<类别>:<终点标识>');
  const flowEl = flowRow ? svc.get(flowRow.eid) : { ok: false, data: { fields: [] } };
  const fm = flowEl.data.fields.find((f) => f.key === 'members')?.value ?? [];
  ok(fm.length >= 3, `反向可达把调用者与触发者都收进链（得到 ${fm.length} 点）`);
  ok(fm.some((m) => m.name === 'touchCache'), '调它的符号在链上');
  ok(fm.some((m) => m.name === 'bindCache'), '在事件回调里触发它的符号也在链上');
  ok(fm.find((m) => m.name === 'saveCache')?.depth === 0, '终点宿主深度＝0');
  ok(flowEl.data.fields.find((f) => f.key === 'certainty')?.value === 'EXTRACTED', '链的成员关系标 EXTRACTED（AST 确定事实）');
  ok(
    db.prepare(`SELECT COUNT(*) c FROM relations WHERE kind = 'triggers' AND provenance = 'auto'`).get().c >= 1,
    '事件注册产出 triggers 边',
  );
  ok(!fm.some((m) => m.name === 'shoutOnce'), '单点终点不成链（shoutOnce 不该进任何链）');
  // 链＝路径不是可达集：每个成员回指自己从谁走过来
  ok(fm.find((m) => m.name === 'saveCache')?.parent === null, '终点宿主 parent＝null');
  ok(fm.find((m) => m.name === 'touchCache')?.parent === 'chain.ts#saveCache', '调用者 parent 指回被调者（路径可还原）');
  ok(fm.find((m) => m.name === 'bindCache')?.via === 'triggers', '事件注册那一跳标 via=triggers（与调用区分）');
  // 二级寻址：元素＋元素值，只看碰这个值的路径
  const bindEid = svc.get('fixture:symbol:chain.ts#bindCache').data.eid;
  const repFocus = chainsOf(db, bindEid, 8, true, 'fixture:key');
  ok(repFocus.hits.length >= 1 && repFocus.hits[0].pathValues.some((v) => v.includes('fixture:key')), 'focus=值 命中碰这个值的路径');
  const repOff = chainsOf(db, bindEid, 8, true, 'zzz-not-a-value');
  ok(repOff.hits.length === 0, '不碰这个值的路径被二级寻址筛掉——链条变集中的机制');
  ok(
    db.prepare(`SELECT COUNT(*) c FROM elements WHERE type = 'concept' AND ref LIKE 'fixture:flow:%'`).get().c ===
      st1.flows,
    '链元素数＝stats.flows',
  );

  const modA = svc.get('fixture:module:.');
  ok(modA.ok && modA.data.type === 'code_module', '根模块元素存在');
  const exports = modA.data.fields.find((f) => f.key === 'interface')?.value?.exports ?? [];
  ok(exports.some((e) => e.name === 'alpha'), 'interface.exports 含 alpha');
  ok(modA.data.fields.find((f) => f.key === 'interface')?.evidence.length === 1, '接口字段带证据');

  const sym = svc.get('fixture:symbol:a.ts#alpha');
  ok(sym.ok && sym.data.name === 'alpha' && sym.data.fields.find((f) => f.key === 'exported')?.value === true, '符号元素可查且标记导出');

  // 阶段 2：sub 依赖根模块
  const sub = svc.get('fixture:module:sub');
  const edges = sub.data.relations.filter((r) => r.kind === 'imports');
  ok(edges.length === 1, 'sub --imports--> .（相对 import 解析成功）');

  // 增量：第二次跑应全部跳过（未动过的文件不再解析）
  const st2 = extractProject(svc, db, 'fixture', fixture, {});
  ok(st2.parsed === 0 && st2.skipped === st1.files, `第二次全跳过（parsed=${st2.parsed} skipped=${st2.skipped}）`);
  ok(st2.modules === 0 && st2.symbols === 0, '跳过时不重写模块/符号');
  ok(st2.flows === 0 && st2.flowDiff.removed === 0, `增量跳过不得误杀已有链（removed=${st2.flowDiff.removed}）`);
  ok(flowRow && svc.get(flowRow.eid).data.state !== 'missing', '增量跑之后链仍存活');
  ok(svc.get('fixture:module:.').ok, '跳过之后已有数据仍可查');

  // --force 才全量重抽；两次全量的计数一致（确定性）
  const histBeforeForce = db.prepare('SELECT COUNT(*) c FROM field_history').get().c;
  const st3 = extractProject(svc, db, 'fixture', fixture, { force: true });
  const st4 = extractProject(svc, db, 'fixture', fixture, { force: true });
  ok(st3.parsed === st1.files && st3.full === true, 'force 触发全量');
  ok(st3.modules === st4.modules && st3.symbols === st4.symbols && st3.edges === st4.edges, '全量两次计数一致（确定性）');
  ok(st3.flows === st4.flows, `链数两次全量一致（${st3.flows} vs ${st4.flows}）`);
  ok(
    st4.flowDiff.added === 0 && st4.flowDiff.removed === 0 && st4.flowDiff.changed === 0 && st4.flowDiff.kept === st4.flows,
    `连跑两次链 diff 必须归零，否则 diff 没人敢信（得到 ${JSON.stringify(st4.flowDiff)}）`,
  );
  ok(
    db.prepare('SELECT COUNT(*) c FROM field_history').get().c === histBeforeForce,
    'P0 幂等：全量重抽两次零新增历史（同值不记账）',
  );
  const symField = db.prepare('SELECT author_kind, state FROM element_fields WHERE eid = ? AND key = ?').get(sym.data.eid, 'kind');
  ok(symField.author_kind === 'agent' && symField.state === 'ai_draft', 'P0 溯源：抽取写入记为 agent / ai_draft');

  // 人改过的字段不被抽取覆盖（protectHuman）
  svc.upsert({ eid: modA.data.eid, authorKind: 'human', fields: { files: { value: ['手写覆盖'] } } });
  extractProject(svc, db, 'fixture', fixture, { force: true });
  const filesField = svc.get(modA.data.eid).data.fields.find((f) => f.key === 'files');
  ok(filesField.state === 'human_edit' && filesField.value[0] === '手写覆盖', 'human_edit 字段不被抽取覆盖');

  // ego：从根模块看得到 sub 与符号
  const ego = svc.ego(modA.data.eid, 1);
  ok(ego.ok && ego.data.nodes.length >= 3 && ego.data.edges.length >= 2, 'ego 邻域有节点与边');

  // 嵌套项目：父目录抽取时跳过已登记的子项目
  const parent = mkdtempSync(join(tmpdir(), 'codemap-parent-'));
  mkdirSync(join(parent, 'child'), { recursive: true });
  writeFileSync(join(parent, 'top.ts'), 'export const top = 1;\n');
  writeFileSync(join(parent, 'child', 'inner.ts'), 'export const inner = 2;\n');
  const { saveScope } = await import('../dist/code/scope.js');
  saveScope(db, {
    name: 'parent-scope',
    roots: [parent],
    excludes: [],
    projects: [{ name: 'child', root: 'child' }],
  });
  const stP = extractProject(svc, db, 'parent', parent, {});
  ok(stP.nestedSkipped >= 1, `父抽取跳过子项目（nestedSkipped=${stP.nestedSkipped}）`);
  ok(stP.files === 2 && stP.parsed === 1, '父目录只解析自己的文件');
  rmSync(parent, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });

  // v4（E-2475）：跨文件 calls——命名导入（a.ts 导入 b.ts 的函数并调用）
  const crossDir = mkdtempSync(join(tmpdir(), 'codemap-cross-'));
  writeFileSync(join(crossDir, 'b.ts'), "export function save(v: string) { localStorage.setItem('k', v); }\n");
  writeFileSync(join(crossDir, 'a.ts'), "import { save } from './b.js';\nexport function caller() { save('x'); }\n");
  const stX = extractProject(svc, db, 'cross', crossDir, {});
  ok(stX.crossCalls >= 1, `跨文件 calls 建边（得到 ${stX.crossCalls}）`);
  ok(stX.crossUnresolved === 0, `相对导入全部解析（crossUnresolved=${stX.crossUnresolved}）`);
  ok(
    !!db
      .prepare(
        `SELECT 1 FROM relations r JOIN elements a ON a.eid = r.src JOIN elements b ON b.eid = r.dst
         WHERE r.kind = 'calls' AND a.name = 'caller' AND b.name = 'save'`,
      )
      .get(),
    'a.ts#caller --calls--> b.ts#save（跨文件）',
  );
  const callerEid = svc.get('cross:symbol:a.ts#caller').data.eid;
  const crossHit = chainsOf(db, callerEid, 8, true).hits.find((h) =>
    [...h.path, ...h.rest].some((p) => p.name === 'save' && p.file === 'b.ts'),
  );
  ok(!!crossHit, '链跨文件不断：caller 的链上含 b.ts 的 save');
  rmSync(crossDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });

  // v6：Python 顶层结构（def/class/常量/注释/docstring）
  const pyDir = mkdtempSync(join(tmpdir(), 'codemap-py-'));
  writeFileSync(
    join(pyDir, 'engine.py'),
    [
      '"""引擎模块：坑雷达读一步执行现场。"""',
      'import util',
      '',
      '# 统一入口：读一步执行现场',
      'def step_from(exec, result):',
      '    return {**exec, **result}',
      '',
      'def parse_doc():',
      '    """把 docstring 当理由。"""',
      '    return 1',
      '',
      'class Engine:',
      '    # 判读命中',
      '    def pick(self, doc):',
      '        return doc',
      '',
      'LEGACY = 1',
    ].join('\n'),
  );
  writeFileSync(join(pyDir, 'util.py'), 'VAL = 1\n');
  const stPy = extractProject(svc, db, 'pyproj', pyDir, {});
  ok(stPy.files === 2 && stPy.parsed === 2, `Python 文件被抽（files=${stPy.files} parsed=${stPy.parsed}）`);
  const pySym = svc.get('pyproj:symbol:engine.py#step_from');
  ok(pySym.ok && pySym.data.fields.find((f) => f.key === 'kind')?.value === 'function', 'Python def 成符号');
  ok(
    (pySym.data.fields.find((f) => f.key === 'doc')?.value ?? '') === '统一入口：读一步执行现场',
    'Python 符号注释原文入库',
  );
  ok(
    (svc.get('pyproj:symbol:engine.py#parse_doc').data.fields.find((f) => f.key === 'doc')?.value ?? '') ===
      '把 docstring 当理由。',
    '注释缺失时用 docstring',
  );
  ok(svc.get('pyproj:symbol:engine.py#Engine.pick').ok, '类方法建 Class.method 符号');
  ok(svc.get('pyproj:symbol:engine.py#LEGACY').ok, '顶层常量成符号');
  const pyMod = svc.get('pyproj:module:engine');
  ok(pyMod.ok && pyMod.data.fields.find((f) => f.key === 'files')?.value.length === 1, 'Python 根目录：一文件一模块');
  ok(
    db
      .prepare(
        `SELECT dst, COUNT(*) c FROM relations r JOIN elements e ON e.eid = r.dst
         WHERE r.kind = 'contains' AND e.ref LIKE 'pyproj:symbol:%' GROUP BY dst HAVING c > 1`,
      )
      .all().length === 0,
    '符号只挂一个模块（重抽不留旧 contains）',
  );
  const pyExports = pyMod.data.fields.find((f) => f.key === 'interface')?.value?.exports ?? [];
  ok(
    ['step_from', 'Engine', 'LEGACY'].every((n) => pyExports.some((e) => e.name === n)),
    'Python 模块 interface.exports 含公开名',
  );
  ok(
    !!db
      .prepare(
        `SELECT 1 FROM relations r JOIN elements s ON s.eid=r.src JOIN elements d ON d.eid=r.dst
         WHERE r.kind='imports' AND s.ref='pyproj:module:engine' AND d.ref='pyproj:module:util'`,
      )
      .get(),
    'Python import 连 imports 边（2D 的线）',
  );
  rmSync(pyDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });

  // v6：删文件清理必须按项目限定——两个项目同名相对路径时，只标本项目 missing
  const delA = mkdtempSync(join(tmpdir(), 'codemap-dela-'));
  const delB = mkdtempSync(join(tmpdir(), 'codemap-delb-'));
  for (const d of [delA, delB]) {
    mkdirSync(join(d, 'lib'), { recursive: true });
    writeFileSync(join(d, 'lib', 'util.js'), 'export const shared = 1;\n');
  }
  extractProject(svc, db, 'dela', delA, { force: true });
  extractProject(svc, db, 'delb', delB, { force: true });
  rmSync(join(delA, 'lib', 'util.js'));
  extractProject(svc, db, 'dela', delA, { force: true });
  const aSym = svc.get('dela:symbol:lib/util.js#shared');
  const bSym = svc.get('delb:symbol:lib/util.js#shared');
  ok(aSym.data.state === 'missing', `A 的已删文件标 missing（得到 ${aSym.data.state}）`);
  ok(bSym.data.state !== 'missing', 'B 的同名相对路径不被误伤');
  rmSync(delA, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  rmSync(delB, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });

  console.log(`✔ extract smoke: ${passed} assertions passed`);
} finally {
  db.close();
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
