/** 2D 首屏 HTTP 冒烟：读接口（真实项目）＋ 写接口（临时库，不污染）＋ 本机边界。 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startUiServer } from '../dist/http/server.js';

const here = dirname(fileURLToPath(import.meta.url));
const project = process.env.CODEMAP_PROJECT ?? join(here, '..');
const h = await startUiServer(project, { port: 43991 });
const tmp = mkdtempSync(join(tmpdir(), 'codemap-w-'));
const h2 = await startUiServer(tmp, { port: 43992 });
let passed = 0;
const ok = (c, m) => {
  assert.ok(c, m);
  passed++;
};
const post = async (url, body) => (await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).json();

try {
  // ---- 读：真实项目 ----
  const home = await (await fetch(h.url + '/')).text();
  ok(home.includes('CodeMap · 项目目录') && home.includes('/api/projects'), '首页是项目目录（main.html）');
  const html = await (await fetch(h.url + '/2d')).text();
  ok(html.includes('CodeMap · 模块层') && html.includes('/api/graph'), '2D 单页在 /2d');
  ok(html.includes('id="editToggle"') && html.includes('/api/create'), '单页含编辑态与写接口');

  const pj = await (await fetch(h.url + '/api/projects')).json();
  ok(pj.ok && Array.isArray(pj.data.tree), 'GET /api/projects 给项目树');
  ok(pj.data.flat.some((p) => p.name === 'dsh-CodeMap-MCP'), '项目树含本仓');
  ok(
    pj.data.flat.every((p) =>
      p.kind === 'collection' ? p.absRoot === '' : typeof p.absRoot === 'string' && p.absRoot.includes('\\'),
    ),
    '项目带绝对目录（集合项目无目录）',
  );

  const ov = await (await fetch(h.url + '/api/overview')).json();
  ok(typeof ov.totals.elements === 'number' && ov.totals.elements > 0, 'overview 有元素数');

  // ---- 账本按项目分开 ----
  const own = pj.data.flat.find((p) => p.name === 'dsh-CodeMap-MCP');
  const lp = await (await fetch(h.url + '/api/logic/projects')).json();
  ok(lp.ok && Array.isArray(lp.data.items) && lp.data.items.some((p) => p.id === own.id), 'GET /api/logic/projects 给有账项目');
  const lc = await (await fetch(h.url + '/api/logic/changes?limit=5&project=' + own.id)).json();
  ok(lc.ok && lc.data.items.length > 0 && lc.data.items.every((c) => c.projectId === own.id), '按 project 取变更，不混别的项目');
  const other = pj.data.flat.find((p) => p.id !== own.id && p.kind !== 'collection');
  if (other) {
    const lg = await (await fetch(h.url + '/api/logic/gaps?project=' + other.id)).json();
    ok(lg.ok && lg.data === null && !!lg.hint, '别的项目不借本仓缺口：data=null 且说明原因');
  }

  const g = await (await fetch(h.url + '/api/graph')).json();
  ok(g.project && g.project.name, 'graph 识别到项目');
  ok(g.counts.modules > 0 && g.counts.symbols > 0, 'graph 有模块/符号');
  ok(g.modules.every((m) => typeof m.eid === 'number'), '模块带 E-号');

  const one = await (await fetch(h.url + '/api/element?eid=' + g.modules[0].eid)).json();
  ok(one.ok && one.data.eid === g.modules[0].eid, '单元素可查');

  const bad = await fetch(h.url + '/api/element');
  ok(bad.status === 400, '缺 eid 返回 400');

  const st0 = await (await fetch(h.url + '/api/state')).json();
  ok(typeof st0.totals.elements === 'number' && st0.status && typeof st0.cursor === 'number', 'GET /api/state 有状态与游标');

  // ---- 写：临时库 ----
  const cr = await post(h2.url + '/api/create', { type: 'concept', name: 'w1', label_zh: '写测试', layer: '核心' });
  ok(cr.ok && cr.data.eid >= 1, 'POST /api/create 建元素');
  const cr2 = await post(h2.url + '/api/create', { type: 'code_module', name: 'src/w' });
  ok(cr2.ok && cr2.data.eid > cr.data.eid, '再建一个元素');
  const lk = await post(h2.url + '/api/link', { src: cr.data.eid, dst: cr2.data.eid, kind: 'implements', note: 't' });
  ok(lk.ok && lk.data.kind === 'implements', 'POST /api/link 连线');
  const fd = await post(h2.url + '/api/field', { eid: cr.data.eid, key: 'status', value: 'partial' });
  ok(fd.ok && fd.data.state === 'human_edit', 'POST /api/field 人改＝human_edit');
  const st = await (await fetch(h2.url + '/api/state')).json();
  ok(st.status.partial === 1 && st.yellow.length === 1, '写后 /api/state 汇总正确');
  const badk = await post(h2.url + '/api/link', { src: cr.data.eid, dst: cr2.data.eid, kind: 'nope' });
  ok(badk.ok === false && badk.reason === 'unknown_kind', '非法 kind 被拒（success-shaped）');
  const un = await post(h2.url + '/api/unlink', { src: cr.data.eid, dst: cr2.data.eid, kind: 'implements' });
  ok(un.ok && un.data.removed === 1, 'POST /api/unlink 删线');

  const noProj = await post(h2.url + '/api/project/scan', { name: '不存在' });
  ok(noProj.ok === false && noProj.reason === 'not_found', '扫描未登记项目给可恢复错误');

  // 当前视角（E-2469）：UI 上报 → 读回
  const vw = await post(h2.url + '/api/view/current', { project: 'w', selected: 2, expanded: [1], visible: [1, 2, 3], lineMode: 'elbow' });
  ok(vw.ok && vw.data.changed === true, 'POST /api/view/current 保存视角');
  const vg = await (await fetch(h2.url + '/api/view/current')).json();
  ok(vg.ok && vg.data.spec.selected === 2 && vg.data.spec.visible.length === 3 && vg.data.spec.expanded[0] === 1, 'GET /api/view/current 读回视角');
  const vw2 = await post(h2.url + '/api/view/current', { project: 'w', selected: 2, expanded: [1], visible: [1, 2, 3], lineMode: 'elbow' });
  ok(vw2.ok && vw2.data.changed === false, '同视角重复上报是 no-op');

  console.log(`✔ http smoke: ${passed} assertions passed @ ${h.url}`);
} finally {
  h.close();
  h2.close();
  await new Promise((r) => setTimeout(r, 150));
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
