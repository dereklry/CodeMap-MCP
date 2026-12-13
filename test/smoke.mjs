/** 服务层冒烟：E-号、字段状态机、历史、乐观锁、裁剪、AI 不能 aligned。 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../dist/store/db.js';
import { ElementService } from '../dist/core/elements.js';

const dir = mkdtempSync(join(tmpdir(), 'codemap-smoke-'));
const db = openDb(dir);
const svc = new ElementService(db);
let passed = 0;
const ok = (cond, msg) => {
  assert.ok(cond, msg);
  passed++;
};

try {
  // 1. 新建（AI 面）：字段自动 ai_draft / origin=ai
  const a = svc.upsert({
    type: 'agent',
    name: 'local_bonsai',
    summary: '零工具子 agent',
    authorKind: 'agent',
    fields: { model: { value: 'bonsai-2-9b' }, context: { value: 262144, inferred: true } },
  });
  ok(a.ok, 'create ok');
  ok(a.data.eid === 1, 'E-1');
  ok(a.data.ref === 'agent:local-bonsai', 'ref 规范化');
  ok(a.data.fields.every((f) => f.state === 'ai_draft' && f.origin === 'ai'), 'AI 字段全部 ai_draft');
  ok(a.data.fields.find((f) => f.key === 'context').inferred === true, 'inferred 保留');

  // 2. 人改写：状态 → human_edit，version+1，历史 +1
  const histBefore = a.data.historyCount;
  const b = svc.upsert({
    eid: 1,
    authorKind: 'human',
    author: 'user',
    fields: { model: { value: 'bonsai-2-9b（本机）' } },
  });
  ok(b.ok, 'human edit ok');
  const model = b.data.fields.find((f) => f.key === 'model');
  ok(model.state === 'human_edit' && model.origin === 'human' && model.version === 2, '人改：状态/来源/版本');
  ok(b.data.historyCount === histBefore + 1, '历史新增一条');

  // 3. AI 不能写 aligned（D11）
  const c = svc.upsert({
    eid: 1,
    authorKind: 'agent',
    fields: { model: { value: 'x', state: 'aligned' } },
  });
  ok(!c.ok && c.reason === 'agent_cannot_align', 'AI 拒绝 aligned');
  ok(c.hint.includes('aligned'), '提示里说明正确做法');

  // 4. 乐观锁
  const d = svc.upsert({ eid: 1, authorKind: 'human', expectedVersion: 99, fields: { model: { value: 'y' } } });
  ok(!d.ok && d.reason === 'version_conflict', '版本冲突可恢复');
  const d2 = svc.upsert({ eid: 1, authorKind: 'human', expectedVersion: 2, fields: { model: { value: 'y' } } });
  ok(d2.ok && d2.data.fields.find((f) => f.key === 'model').version === 3, '期望版本匹配则写入');

  // 4.5 P0 幂等：同值写入＝no-op（不 bump 版本、不记历史、不落事件、不刷 updated_at）
  const histNoop = db.prepare('SELECT COUNT(*) c FROM field_history').get().c;
  const eventsNoop = db.prepare('SELECT COUNT(*) c FROM events').get().c;
  const sameField = svc.upsert({ eid: 1, authorKind: 'agent', fields: { model: { value: 'y' } } });
  ok(sameField.ok, '同值写入返回成功（success-shaped，不是错误）');
  ok(sameField.data.fields.find((f) => f.key === 'model').version === 3, '同值：版本不变');
  ok(db.prepare('SELECT COUNT(*) c FROM field_history').get().c === histNoop, '同值：不记历史');
  ok(db.prepare('SELECT COUNT(*) c FROM events').get().c === eventsNoop, '同值：不落事件');
  const updBefore = sameField.data.updatedAt;
  const sameCols = svc.upsert({ eid: 1, authorKind: 'agent', name: 'local_bonsai', summary: '零工具子 agent' });
  ok(sameCols.ok && sameCols.data.updatedAt === updBefore, '元素列同值：不刷 updated_at');

  // 5. 搜索 / 别名 / 编号三种入口
  ok(svc.search('bonsai').ok && svc.search('bonsai').data.length === 1, '搜索命中');
  ok(svc.get('E-1').ok && svc.get('1').ok && svc.get('agent:local-bonsai').ok, '三种键都能取');

  // 6. 裁剪：只影响显示属性，元素仍可查
  db.prepare('INSERT INTO element_curation (eid,key,attention,at,by) VALUES (?,?,?,?,?)').run(
    1, 'context', 'hidden', new Date().toISOString(), 'user',
  );
  ok(svc.get(1).data.curation.some((x) => x.key === 'context' && x.attention === 'hidden'), '裁剪标记读得出');
  ok(svc.get(1).data.alive === true, '隐藏不影响存在');

  // 7. 未知类型 / 缺名字：可恢复错误
  ok(svc.upsert({ type: 'nope', name: 'x', authorKind: 'human' }).reason === 'unknown_type', '未知类型被拒');
  ok(svc.upsert({ type: 'agent', authorKind: 'human' }).reason === 'missing_type_or_name', '缺 name 被拒');

  // 8. 第二个元素 + 关系；v2：手工边带 provenance/note
  const e = svc.upsert({ type: 'mcp_server', name: 'dsh-codegraph-mcp', authorKind: 'human' });
  ok(e.data.eid === 2, 'E-2');
  db.prepare(
    'INSERT INTO relations (src,dst,kind,provenance,status,note,created_at) VALUES (?,?,?,?,?,?,?)',
  ).run(1, 2, 'invokes', 'manual', 'active', 'agent 调用 codegraph 查符号', new Date().toISOString());
  const rel = svc.get(1).data.relations;
  ok(rel.length === 1 && rel[0].kind === 'invokes', '关系双向可读');
  const relRow = db.prepare('SELECT provenance, note FROM relations WHERE src=1 AND dst=2').get();
  ok(relRow.provenance === 'manual' && relRow.note.includes('codegraph'), 'v2：手工边带来源与说明');

  // 9. v2 迁移：scopes/projects 表 + concept 类型可用
  ok((db.prepare('SELECT COUNT(*) c FROM scopes').get()).c === 0, 'v2：scopes 表存在');
  {
    // 必填校验说人话（2026-10-27 晚）：漏 authorKind 不再一路走到 SQLite 参数绑定
    const noKind = svc.upsert({ type: 'concept', name: '漏了 authorKind 的调用', fields: { role: { value: 'x' } } });
    ok(
      !noKind.ok && noKind.reason === 'missing_author_kind' && /authorKind/.test(noKind.hint),
      `漏 authorKind → 人话报错（实得 ${noKind.ok ? '写进去了' : `${noKind.reason}`}）`,
    );
    const byAuthor = svc.upsert({ type: 'concept', name: '只给 author 的调用', author: 'agent', fields: { role: { value: 'x' } } });
    ok(byAuthor.ok, '只给 author 时按它推断 authorKind（兜底，不报错）');
    db.prepare('DELETE FROM element_fields WHERE eid = ?').run(byAuthor.data.eid);
    db.prepare('DELETE FROM elements WHERE eid = ?').run(byAuthor.data.eid);
  }
  const concept = svc.upsert({ type: 'concept', name: '经验注入雷达', authorKind: 'human', fields: { role: { value: 'guards' } } });
  ok(concept.ok && concept.data.type === 'concept', 'v2：concept 类型可建（D19）');

  // 10. 合并（R19）：两个模块并成一个插件元素
  const r1 = svc.upsert({ type: 'concept', name: '经验注入雷达', authorKind: 'human' });
  const r2 = svc.upsert({ type: 'concept', name: '经验归档闸', authorKind: 'human' });
  ok(r1.ok && r2.ok, '两个来源建立');
  const src1 = r1.data.eid;
  const src2 = r2.data.eid;
  db.prepare('INSERT INTO relations (src,dst,kind,provenance,created_at) VALUES (?,?,?,?,?)').run(
    1, src1, 'injects', 'manual', new Date().toISOString(),
  );
  db.prepare('INSERT INTO relations (src,dst,kind,provenance,created_at) VALUES (?,?,?,?,?)').run(
    src1, src2, 'guards', 'manual', new Date().toISOString(),
  );

  const m = svc.merge({ sources: [src1, src2], mode: 'absorb', name: '自我迭代-经验和坑', type: 'plugin', note: '用户认为是一个插件' });
  ok(m.ok, '合并成功');
  const merged = m.data;
  ok(merged.name === '自我迭代-经验和坑' && merged.type === 'plugin', '合并后改名/改类型');

  const old = svc.get(src1);
  ok(old.ok && old.data.eid === merged.eid && old.data.mergedInto === merged.eid && old.data.requestedEid === src1, '旧编号跳转到目标');

  const rels = merged.relations;
  ok(rels.some((x) => x.kind === 'injects' && x.otherEid === 1 && x.direction === 'in'), '来源的关系重定向到目标');
  ok(!rels.some((x) => x.kind === 'guards' && x.otherEid === merged.eid), '来源之间的边变自环后被删');

  const found = svc.search('经验注入雷达');
  ok(found.ok && found.data.some((x) => x.eid === merged.eid), '旧名字仍可搜到目标（别名）');
  ok(
    (db.prepare('SELECT COUNT(*) c FROM element_merges WHERE target_eid = ?').get(merged.eid)).c >= 1,
    '合并留审计记录',
  );

  // 11. 包住式合并（R19 group）：父包住子，子保留；可 ungroup 还原
  const g1 = svc.upsert({ type: 'concept', name: '经验注入雷达', authorKind: 'human' });
  const g2 = svc.upsert({ type: 'concept', name: '经验归档闸', authorKind: 'human' });
  const gm = svc.merge({ sources: [g1.data.eid, g2.data.eid], mode: 'group', name: '自我迭代-经验和坑(包裹)', type: 'plugin' });
  ok(gm.ok, '包住式合并成功');
  const parent = gm.data;
  ok(parent.relations.filter((x) => x.kind === 'groups').length === 2, '父有两条 groups 边');
  ok(svc.get(g1.data.eid).data.alive === true && !svc.get(g1.data.eid).data.mergedInto, '子元素保留、不被墓碑');
  ok(svc.get(g1.data.eid).data.eid === g1.data.eid, '子仍用原编号');

  const ug = svc.ungroup(parent.eid);
  ok(ug.ok && ug.data.children.length === 2, 'ungroup 返回子清单');
  ok(svc.get(parent.eid).data.alive === false, '父已退役（墓碑无 successor）');
  ok(svc.get(g1.data.eid).data.alive === true, '子的关系不受影响');

  // 12. P2：code_map（任务→文件）与 impact（反向依赖）
  const { codeMapData } = await import('../dist/core/where.js');
  const { impactData } = await import('../dist/core/impact.js');
  const mod = svc.upsert({
    type: 'code_module',
    name: 'src/lib',
    summary: '库',
    authorKind: 'agent',
    fields: { files: { value: ['src/lib/a.ts'] } },
  });
  const symA = svc.upsert({
    type: 'code_symbol',
    name: 'alpha',
    summary: 'const @ src/lib/a.ts:3',
    authorKind: 'agent',
    fields: { file: { value: 'src/lib/a.ts' }, line: { value: 3 }, exported: { value: true } },
  });
  const app = svc.upsert({
    type: 'code_module',
    name: 'src/app',
    authorKind: 'agent',
    fields: { files: { value: ['src/app/main.ts'] } },
  });
  const tester = svc.upsert({
    type: 'code_symbol',
    name: 'checkAlpha',
    authorKind: 'agent',
    fields: { file: { value: 'test/lib.smoke.mjs' }, line: { value: 7 }, exported: { value: false } },
  });
  svc.link({ src: mod.data.eid, dst: symA.data.eid, kind: 'contains', authorKind: 'agent' });
  svc.link({ src: app.data.eid, dst: symA.data.eid, kind: 'imports', provenance: 'auto', authorKind: 'agent' });
  svc.link({ src: tester.data.eid, dst: symA.data.eid, kind: 'imports', provenance: 'auto', authorKind: 'agent' });

  const cm = codeMapData(db, 'alpha');
  ok(cm.candidates[0]?.file === 'src/lib/a.ts', 'code_map：任务词落到文件');
  ok(cm.candidates[0]?.symbols[0]?.name === 'alpha' && cm.candidates[0]?.symbols[0]?.line === 3, 'code_map：带行号');
  ok(cm.candidates[0]?.module?.name === 'src/lib', 'code_map：带所属模块');
  ok(codeMapData(db, '不存在的词xyz').candidates.length === 0, 'code_map：没命中给空 + hint');
  ok(codeMapData(db, '', { eid: symA.data.eid }).candidates[0]?.file === 'src/lib/a.ts', 'code_map：E-号入口');

  const im = impactData(db, symA.data.eid, { depth: 2 });
  ok(!!im && im.nodes.some((n) => n.eid === app.data.eid && n.via === 'imports'), 'impact：反向找到依赖方');
  ok(im.nodes.some((n) => n.eid === mod.data.eid), 'impact：含 contains 父模块（默认）');
  ok(im.tests.includes('test/lib.smoke.mjs'), 'impact：识别测试文件');
  const imStrict = impactData(db, symA.data.eid, { depth: 2, strict: true });
  ok(!imStrict.nodes.some((n) => n.eid === mod.data.eid), 'impact strict：人工边不参与');
  ok(imStrict.nodes.some((n) => n.eid === app.data.eid), 'impact strict：机器边仍参与');

  // 13. 项目树（P2.5）：合并只改目录关系，不动元素归属
  const { projectTree, mergeProjects, setProjectParent, addProject, scanProject } = await import('../dist/core/projects.js');
  const at = new Date().toISOString();
  db.prepare('INSERT INTO scopes (name, roots, excludes, langs, created_at, updated_at) VALUES (?,?,?,?,?,?)').run(
    's1', JSON.stringify([dir]), '[]', '["ts"]', at, at,
  );
  const sid = db.prepare('SELECT id FROM scopes WHERE name = ?').get('s1').id;
  const insP = db.prepare('INSERT INTO projects (scope_id, name, root, kind, read_only, created_at) VALUES (?,?,?,?,0,?)');
  insP.run(sid, 'pa', 'a', 'dir', at);
  insP.run(sid, 'pb', 'b', 'dir', at);
  const elemsBefore = db.prepare('SELECT COUNT(*) c FROM elements').get().c;
  const mm = mergeProjects(db, svc, { name: 'pc', sources: ['pa', 'pb'] });
  ok(mm.ok && mm.data.children.length === 2, '项目合并：C 包含 A+B');
  const pc = projectTree(db).find((n) => n.name === 'pc');
  ok(pc && pc.children.length === 2, '项目树：C 有两个子节点');
  ok(db.prepare('SELECT COUNT(*) c FROM elements').get().c >= elemsBefore, '合并不删元素（只加目录节点）');
  ok(setProjectParent(db, svc, 'pa', null).ok, '人工改父级：提升为根');
  ok(projectTree(db).some((n) => n.name === 'pa'), '提升后 pa 是根节点');
  ok(mergeProjects(db, svc, { name: 'x', sources: ['pa'] }).ok === false, '少于两个来源拒绝合并');
  const addP = addProject(db, svc, { name: 'pd', root: dir, parent: 'pc', note: '目录外的 skill 类项目' });
  ok(addP.ok, 'project add：登记新项目目录');
  ok(projectTree(db).find((n) => n.name === 'pc')?.children.some((c) => c.name === 'pd'), 'project add：挂到指定父项目');
  ok(addProject(db, svc, { name: 'pd', root: dir }).ok === false, 'project add：重名拒绝');
  const pcol = addProject(db, svc, { name: 'pcol', collection: true, note: '集合体' });
  ok(pcol.ok && projectTree(db).find((n) => n.name === 'pcol')?.kind === 'collection', 'project add --collection：无目录集合项目');
  ok(scanProject(db, svc, { project: 'pcol' }).ok === false, '集合项目不能扫描（2D 走聚合）');

  // 14. P3：批次 + roadmap
  const { runBatch } = await import('../dist/store/db.js');
  const { changeFeed } = await import('../dist/core/feed.js');
  const { roadmapData } = await import('../dist/core/roadmap.js');
  runBatch(db, 'test', { project: 'p1' }, () =>
    svc.upsert({ eid: symA.data.eid, authorKind: 'agent', fields: { note: { value: 'x' } } }),
  );
  const feed = changeFeed(db, 0);
  ok(feed.batches.some((b) => b.source === 'test' && b.summary.project === 'p1'), 'change_feed：按批次给摘要');
  ok(changeFeed(db, feed.cursor).batches.length === 0, 'change_feed：since 之后无变化');
  const rd1 = svc.upsert({ type: 'concept', name: 'R9x', authorKind: 'agent', fields: { status: { value: 'missing' }, layer: { value: '设计' } } });
  const rd2 = svc.upsert({ type: 'concept', name: 'R9y', authorKind: 'agent', fields: { status: { value: 'partial' }, layer: { value: 'AI支撑' } } });
  svc.link({ src: rd1.data.eid, dst: rd2.data.eid, kind: 'depends_on', provenance: 'manual' });
  const rm = roadmapData(db, 5);
  ok(rm.layers.some((l) => l.layer === '设计'), 'roadmap：按层分组');
  ok(rm.next.some((n) => n.eid === rd2.data.eid), 'roadmap：无阻塞项进 next');
  ok(rm.blocked.some((b) => b.eid === rd1.data.eid && b.blockedBy.includes(rd2.data.eid)), 'roadmap：depends_on 未完成则 blocked');

  // 15. P4：constraints 检索 + verify 记录
  const { constraintsData } = await import('../dist/core/constraints.js');
  const { verifyData } = await import('../dist/core/verify.js');
  const { appendEvent } = await import('../dist/store/db.js');
  const c1 = svc.upsert({
    type: 'concept', name: 'D99 测试决策', authorKind: 'agent',
    fields: { kind: { value: 'decision' }, layer: { value: '约束' }, label_zh: { value: '测试决策' }, rule: { value: '永远别软删' }, source: { value: '§19 D99' } },
  });
  svc.upsert({
    type: 'concept', name: '坑99 测试坑', authorKind: 'agent',
    fields: { kind: { value: 'pitfall' }, layer: { value: '约束' }, label_zh: { value: '测试坑' }, rule: { value: '先看编码' }, source: { value: '§18 #99' } },
  });
  ok(constraintsData(db, { query: '软删' }).items.some((i) => i.eid === c1.data.eid), 'constraints：按词命中决策');
  ok(constraintsData(db, { kind: 'pitfall' }).items.every((i) => i.kind === 'pitfall'), 'constraints：kind 过滤');
  appendEvent(db, 'verify.run', { suite: 'smoke', ok: true, assertions: 99, ms: 12, tail: '' });
  const vd = verifyData(db, 5);
  ok(vd.runs[0]?.suite === 'smoke' && vd.lastGreenSuites.includes('smoke') === false, 'verify：读最近运行（单条不成整批）');

  // 16. P5：pulse + design_vs_code
  const { pulseData } = await import('../dist/core/pulse.js');
  const { reconcileData } = await import('../dist/core/reconcile.js');
  const pl = pulseData(db, dir, 7);
  ok(pl.byDay.length === 7 && pl.writes > 0, 'pulse：按天分桶且有写入计数');
  ok(pl.days === 7 && pl.from <= pl.to, 'pulse：窗口正确');
  const rc = reconcileData(db, 10);
  ok(rc.red.some((r) => r.eid === rd1.data.eid), 'reconcile：无 implements 边的红项');
  ok(rc.gray.some((g) => g.name === 'src/lib'), 'reconcile：无设计归属的模块进灰名单');

  // 17. P1：brief / self_check 在空项目也能渲染（runbook 回退、构建未找到）
  const { briefData } = await import('../dist/core/brief.js');
  const { selfCheckData } = await import('../dist/core/selfcheck.js');
  const { renderBrief, renderSelfCheck } = await import('../dist/mcp/render.js');
  const brief = renderBrief(briefData(db, dir), 1200);
  ok(brief.includes('runbook=none') && brief.includes('shape '), 'P1 brief：无 package.json 时 runbook=none 仍可渲染');
  ok(brief.includes('scope s1') && brief.includes('5 个项目'), 'P1 brief：给 scope 与项目数');
  ok(brief.includes('pa (E-') && brief.includes('pb (E-') && brief.includes('pc (E-') && brief.includes('pd (E-') && brief.includes('pcol (E-'), 'P1 brief：项目树带元素号');
  ok(brief.includes('切项目 code_map'), 'P1 brief：给按名字切换的入口');
  ok(brief.includes('constraints L1 事故'), 'L1/S2：brief 显示 L1/L2/推断/声明计数');
  const self = renderSelfCheck(selfCheckData(db, dir), 800);
  ok(self.includes('self ·') && self.includes('integrity'), 'P1 self_check：构建/完整性字段齐');
  ok(self.includes('同值'), 'P1 self_check：报历史同值比例');
  ok(self.includes('tier small'), 'P1 self_check：空库按 small 档');

  // 18. P6：按规模分档预算（E-2471）+ 会话账本（E-2472）
  const { tierForFiles } = await import('../dist/core/budget.js');
  const { BudgetLedger } = await import('../dist/mcp/ledger.js');
  ok(tierForFiles(100).tier === 'small' && tierForFiles(100).budget === 5000, 'budget：<500 文件 → small/5000');
  ok(tierForFiles(500).budget === 7000 && tierForFiles(5000).budget === 7000, 'budget：500–5000 文件 → mid/7000');
  ok(tierForFiles(5001).budget === 9000, 'budget：>5000 文件 → large/9000');
  ok(
    tierForFiles(10).budget <= tierForFiles(1000).budget && tierForFiles(1000).budget <= tierForFiles(10000).budget,
    'budget：单调不变量（大档不少给）',
  );
  const led = new BudgetLedger(1000);
  ok(led.factor() === 1 && led.note() === null, 'ledger：未到 60% 不提示不降档');
  led.charge(650);
  ok(Math.abs(led.factor() - 0.6) < 1e-9 && !!led.note(), 'ledger：60% 后降档 0.6× 并提示');
  led.charge(150);
  ok(Math.abs(led.factor() - 0.35) < 1e-9, 'ledger：80% 后降档 0.35×');
  led.charge(150);
  ok(Math.abs(led.factor() - 0.2) < 1e-9, 'ledger：95% 后降到 0.2×');

  // 19. P6 写面闭环：关系 pending→active、改动登记、字段核对、交流
  const { relationCreate, setRelationStatus, changeRecord, fieldConfirm, inboxData, threadPost } = await import(
    '../dist/core/collab.js'
  );
  const p1 = svc.upsert({ type: 'concept', name: 'P6-A', authorKind: 'agent', fields: { label_zh: { value: 'P6-A' } } });
  const p2 = svc.upsert({ type: 'concept', name: 'P6-B', authorKind: 'agent' });
  const relC = relationCreate(db, svc, { src: p1.data.eid, dst: p2.data.eid, kind: 'serves', note: '测试边' });
  ok(relC.ok && relC.data.status === 'pending', 'relation_create：agent 建边默认 pending（D18）');
  const relRowPending = db.prepare("SELECT status FROM relations WHERE src = ? AND dst = ? AND kind = 'serves'").get(p1.data.eid, p2.data.eid);
  ok(relRowPending.status === 'pending', 'relation_create：库里也是 pending');
  const relS = setRelationStatus(db, { src: p1.data.eid, dst: p2.data.eid, kind: 'serves', status: 'active' });
  ok(relS.ok && relS.data.status === 'active', 'relation_set_status：确认后 active');
  const cr = runBatch(db, 'test', { tool: 'change_record' }, () =>
    changeRecord(db, { elements: [p1.data.eid], intent: '写面测试意图' }),
  );
  ok(cr.ok && cr.data.id > 0 && db.prepare('SELECT COUNT(*) c FROM changes').get().c >= 1, 'change_record：进 changes');
  ok(
    changeFeed(db, 0).batches.some((b) => b.summary.intent === '写面测试意图' && Array.isArray(b.summary.elements) && b.summary.elements.includes(p1.data.eid)),
    'change_feed：批次能读到 intent 与涉及元素',
  );
  const fc = fieldConfirm(db, { eid: p1.data.eid, key: 'label_zh', verdict: 'consistent', findings: 'smoke' });
  ok(fc.ok && fc.data.state === 'ai_confirm', 'field_confirm：到 ai_confirm（不是 aligned）');
  ok(
    db.prepare("SELECT state FROM element_fields WHERE eid = ? AND key = 'label_zh'").get(p1.data.eid).state === 'ai_confirm',
    'field_confirm：库里字段状态 ai_confirm',
  );
  db.prepare("UPDATE element_fields SET state = 'aligned' WHERE eid = ? AND key = 'label_zh'").run(p1.data.eid);
  const fcAligned = fieldConfirm(db, { eid: p1.data.eid, key: 'label_zh', verdict: 'consistent' });
  ok(!fcAligned.ok && fcAligned.reason === 'already_aligned', 'field_confirm：aligned 字段拒绝覆盖（D11）');
  const tp = threadPost(db, svc, { eid: p1.data.eid, body: '请核对这条', title: '测试讨论' });
  ok(tp.ok && tp.data.threadId > 0 && tp.data.messages === 1, 'thread_post：建 thread + 第一条消息');
  ok(inboxData(db).threads.some((t) => t.id === tp.data.threadId), 'inbox：看到未关闭讨论');

  // 20. P6 视角：current 存取与幂等（E-2469）
  const { saveCurrentView, currentView } = await import('../dist/core/view.js');
  ok(currentView(db).spec === null, 'view：未上报时为空');
  const sv = saveCurrentView(db, { project: 'p', selected: 2, expanded: [1, 2], visible: [1, 2, 3, 99] });
  ok(sv.ok && sv.data.changed === true, 'view：保存 current');
  const cv = currentView(db);
  ok(cv.spec && cv.spec.selected === 2 && cv.spec.visible.length === 4, 'view：读回 selected/visible');
  const sv2 = saveCurrentView(db, { project: 'p', selected: 2, expanded: [1, 2], visible: [1, 2, 3, 99] });
  ok(sv2.data.changed === false, 'view：同 spec 重复上报是 no-op');

  // 21. P6 语义腿（E-2473）：中文 2-gram
  const { semanticSearch } = await import('../dist/core/semantic.js');
  const s1 = svc.upsert({ type: 'concept', name: '语义甲', summary: '把重复的值写入折叠成 no-op，历史不再变长', authorKind: 'agent' });
  const s2 = svc.upsert({ type: 'concept', name: '语义乙', summary: '抽取器按文件增量解析', authorKind: 'agent' });
  const hits = semanticSearch(db, '同值写入', { limit: 5 });
  ok(hits.some((h) => h.eid === s1.data.eid) && !hits.some((h) => h.eid === s2.data.eid), 'semantic：中文概念句命中（2-gram），无关项不中');
  ok(
    semanticSearch(db, '同值写入', { exclude: new Set([s1.data.eid]) }).every((h) => h.eid !== s1.data.eid),
    'semantic：exclude 生效',
  );
  ok(semanticSearch(db, '').length === 0, 'semantic：空查询回空');

  // 22. P6 裁剪授权（E-2470）：hidden 复推禁令 + inbox 过滤
  const { curationSet } = await import('../dist/core/collab.js');
  const curA = svc.upsert({ type: 'concept', name: '裁剪甲', authorKind: 'agent', fields: { label_zh: { value: '裁剪甲' } } });
  const cs = curationSet(db, svc, { eid: curA.data.eid, key: 'label_zh', attention: 'hidden' });
  ok(cs.ok && cs.data.changed, 'curation_set：hidden 入表');
  ok(curationSet(db, svc, { eid: curA.data.eid, key: 'label_zh', attention: 'hidden' }).data.changed === false, 'curation_set：同 attention 幂等');
  const blocked = svc.upsert({ eid: curA.data.eid, authorKind: 'agent', fields: { label_zh: { value: '改' } } });
  ok(!blocked.ok && blocked.reason === 'hidden_field', '复推禁令：agent 写 hidden 字段被拒');
  ok(curationSet(db, svc, { eid: curA.data.eid, key: 'label_zh', attention: 'normal' }).data.changed, 'curation_set：normal 恢复');
  ok(svc.upsert({ eid: curA.data.eid, authorKind: 'agent', fields: { label_zh: { value: '改' } } }).ok, '恢复后 agent 可写');
  db.prepare("UPDATE element_fields SET state = 'stale' WHERE eid = ? AND key = 'label_zh'").run(curA.data.eid);
  const staleBefore = inboxData(db).staleFields;
  curationSet(db, svc, { eid: curA.data.eid, key: 'label_zh', attention: 'hidden' });
  ok(inboxData(db).staleFields === staleBefore - 1, 'inbox：stale 计数排除 hidden 字段');

  // 23. scope add 不得误删 scope 根外的项目（project add 登记的外挂目录）
  const extDir = mkdtempSync(join(tmpdir(), 'codemap-ext-'));
  const ext = addProject(db, svc, { name: 'pext', root: extDir });
  ok(ext.ok, 'project add：scope 根外目录可登记');
  const { saveScope } = await import('../dist/code/scope.js');
  saveScope(db, { name: 's1', roots: [dir], excludes: [], projects: [{ name: 'pa', root: 'a' }, { name: 'pb', root: 'b' }] });
  ok(projectTree(db).some((n) => n.name === 'pext'), 'scope add 不误删 scope 根外的外挂项目');
  ok(!projectTree(db).some((n) => n.name === 'pd'), 'scope add 仍删除根内未列出的项目');
  rmSync(extDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });

  console.log(`✔ service smoke: ${passed} assertions passed`);
} finally {
  db.close();
  rmSync(dir, { recursive: true, force: true });
}
