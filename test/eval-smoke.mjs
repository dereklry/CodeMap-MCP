/** C6 评价体系冒烟闸：真实评分表 + 人为破坏的样本 + /api/eval 与 /eval 页面。
 *  闸的立论＝评价体系自己定的：分数由人来定，**机器只证「这分怎么来」**——
 *  所以这里断言的是"完整性/对账能不能被抓到"，不是"分数好不好"。 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { capEvalData, renderCapEval } from '../dist/core/cap-eval.js';
import { startUiServer } from '../dist/http/server.js';

const here = dirname(fileURLToPath(import.meta.url));
const project = process.env.CODEMAP_PROJECT ?? join(here, '..');
let passed = 0;
const ok = (c, m) => {
  assert.ok(c, m);
  passed++;
};
const near = (a, b, t = 0.051, m = '') => ok(a != null && Math.abs(a - b) <= t, `${m} 期望 ${b}，实得 ${a}`);

/* ---------------- 1. 真实评分表（唯一事实源＝docs/） ---------------- */
const d = capEvalData(project);
ok(d.missingFiles.length === 0, `三份评价档都在（缺：${d.missingFiles.join('/') || '无'}）`);
ok(d.directions.length === 5, '解析出 C1–C5 五个方向');
ok(
  d.directions.map((x) => x.key).join(',') === 'C1,C2,C3,C4,C5',
  '方向顺序＝C1…C5',
);
ok(d.directions.every((x) => x.items.length >= 4), '每个方向至少 4 个评分项');
ok(d.computed.proof === 5, `机检 C6 证明数＝5（实得 ${d.computed.proof}）`);
ok(d.computed.proofDirs.join(',') === 'C1,C2,C3,C4,C5', '五个方向都有完整推导行');
ok(d.declared.c6 === '5/5', 'md 里 C6 声明 5/5');
ok(d.drifts.length === 0, `四处表与算式当前自洽（实得 ${d.drifts.length} 处待核：${d.drifts.map((r) => r.where + '=' + r.detail).join(' | ')}）`);
/**
 * 分数**不写死**（2026-10-26 教训）：这一度是 `near(total, 8.4)` ＋ `rawTotal 277.9`，
 * 结果表一涨（8.4→10.3）测试就炸——测试该验的是**自洽**（合计＝五方向之和、原始分＝各行之和、
 * md 记录行的分数＝明细算出来的分数），不是某一次的数值。数值由 §0 总表与明细自己管，机检负责抓不一致。
 */
const sumScaled = d.directions.reduce((a, x) => a + (x.tableScore ?? 0), 0);
near(d.computed.total, Math.round(sumScaled * 10) / 10, 0.051, `合计分＝五方向折算之和（Σ${sumScaled.toFixed(1)} vs ${d.computed.total}）`);
const sumRaw = d.directions.reduce((a, x) => a + (x.totalRowRaw ?? 0), 0);
near(d.computed.rawTotal, sumRaw, 0.051, `原始总分＝五方向合计行之和（${sumRaw.toFixed(1)}/500）`);
ok(d.computed.total > 0 && d.computed.total <= 15, `合计分在 0–15 区间内（实得 ${d.computed.total}）`);
/**
 * 可复算率：**别钉数字**（改表/补一行它就变；写死只会误报"功能坏"——这轮 C4 那行变可算后 5→6 就撞过）。
 * 钉三件不变的事：总行数＝24、分子分母合法、渲染里报的数与计算一致。
 */
ok(
  d.computed.recomputable.total === 24 &&
    d.computed.recomputable.ok >= 1 &&
    d.computed.recomputable.ok <= d.computed.recomputable.total,
  `可复算率分子/分母合法（${d.computed.recomputable.ok}/${d.computed.recomputable.total}，总行数应为 24）`,
);
const c5 = d.directions.find((x) => x.key === 'C5');
ok(c5.items.length === 5 && c5.items.some((i) => i.name.includes('现场送达')), 'C5 有「现场送达」行（不依赖调用的第二条通道）');
const c4 = d.directions.find((x) => x.key === 'C4');
const pfRow = c4.items.find((i) => i.name.includes('单入口 preflight'));
ok(!!pfRow, 'C4 有「单入口 preflight」行');
near(pfRow.score, pfRow.weight, 0.051, `C4「单入口 preflight」按标准翻满（${pfRow.score}/${pfRow.weight}）——这行验机制在不在，不钉方向总分`);
/**
 * C4「实测选择正确率」：**不钉当期得分**（跑之前 0、跑之后随 N 变；钉死只会误报）。
 * 钉的是口径本身：实际值必须写成 N/10，且得分＝20×(N/10)。没跑就是 N=0、得分 0——那是自洽，不是特例。
 */
const accRow = c4.items.find((i) => i.name.includes('实测选择正确率'));
ok(!!accRow, 'C4 有「实测选择正确率」行');
const accN = /(\d+)\/10/.exec(accRow?.actual ?? '');
ok(!!accN, `该行实际值必须写成 N/10（便于复算；实得「${(accRow?.actual ?? '').slice(0, 40)}」）`);
if (accN) near(accRow.score, Number(accN[1]) * 2, 0.051, `得分＝20×(N/10)：N=${accN[1]} → 应 ${Number(accN[1]) * 2}，实得 ${accRow.score}`);
const c1 = d.directions.find((x) => x.key === 'C1');
ok(c1.items.length === 7, 'C1 新口径 7 个评分项（含「第三源：申报」）');
ok(c1.items.some((i) => i.name.includes('第三源') && i.recheck.kind !== 'proportional'), '申报项用档位式标准，机器不回算（不猜）');
ok(!c1.items.some((i) => i.name === '自动 vs 手工'), '旧「自动 vs 手工」成本口径已下线');
for (const x of d.directions) {
  near(x.sumItems, x.totalRowRaw, 0.051, `${x.key} Σ项得分＝合计行`);
  near(x.scaledFromSum, x.tableScore, 0.051, `${x.key} 明细折算＝§0 总表`);
  near(x.scaledFromSum, x.declaredScaled, 0.051, `${x.key} 明细折算＝小标题`);
  ok(x.items.every((i) => i.missing.length === 0), `${x.key} 每行四要素齐`);
  ok(x.items.every((i) => i.recheck.ok !== false), `${x.key} 没有"公式对不上得分"的行`);
  ok(!!x.next, `${x.key} 有下一步（界面用来定迭代方向）`);
  ok(!!x.board, `${x.key} 有最短的板`);
}
const cover = d.directions.find((x) => x.key === 'C1').items.find((i) => i.name === '模型覆盖');
ok(cover.recheck.kind === 'proportional' && cover.recheck.ok === true, 'C1·模型覆盖 走比例式复算且对得上');
const tier = d.directions.find((x) => x.key === 'C1').items.find((i) => i.name.includes('推断占比'));
ok(tier.recheck.kind === 'tiered' && tier.recheck.ok === null, '档位式公式不判红（标人工）');
ok(d.history.length >= 3, `评价记录 ≥3 行（首评 · 口径断点 · 本轮），实得 ${d.history.length}`);
ok(
  d.history.at(-1).total.includes(String(d.computed.total)),
  `评价记录最新行的分数＝明细算出的合计（记录 ${d.history.at(-1).total} vs 明细 ${d.computed.total}/15）——记录与表不一致就是漂移`,
);
ok(d.history.some((h) => h.scores.C1 === 1.6), '留了「同口径基线」行（C1 1.6）——换权重的涨幅必须可比，否则是权重给的');
ok(d.roadmap.length >= 3, '迭代顺序表（现在/P1/P2/P3）解析出来');
/** 顺序一句话：不钉原话（改文必炸），钉"它确实在排 C4/C5 这两件事" */
ok(/C4/.test(d.orderNote) && /C5/.test(d.orderNote), `顺序一句话提到了 C4 与 C5（实得：${d.orderNote.slice(0, 60)}…）`);
const text = renderCapEval(d, 4000);
ok(text.includes('C6 机检') && text.includes('下一步：') && text.includes('趋势：'), 'CLI 文本渲染有头有下一步有趋势');

/* ---------------- 2. 坏样本：三类破坏必须被抓到 ---------------- */
const tmp = mkdtempSync(join(tmpdir(), 'codemap-eval-'));
const GOOD = `# 评分标准（样本）

## 0. 总表

| # | 方向 | 得分/3 | 主要缺口 |
| --- | --- | ---: | --- |
| C1 | 甲 | **1.8** | g1 |
| C2 | 乙 | **1.2** | g2 |
| **C1–C5** |  | **3.0/15** |  |
| C6 | 证明 | **2/2** |  |

## 1. C1 甲｜60/100 → **1.8**

| 项 | 权重 | 公式 / 标准 | 实际 | 得分 | 证据 |
| --- | ---: | --- | --- | ---: | --- |
| 覆盖 | 60 | 60 × 命中/总数 | 3/5 = 60% | **36.0** | grep x |
| 生命周期 | 40 | ≥90% 满；≥50% 半；否则 0 | 0/5 | **24.0** | db: status |
| **合计** | 100 |  |  | **60.0 → 1.8** |  |

**解读**：样本。

## 2. C2 乙｜40/100 → **1.2**

| 项 | 权重 | 公式 / 标准 | 实际 | 得分 | 证据 |
| --- | ---: | --- | --- | ---: | --- |
| 检查 | 40 | 有 check 满；没有 0 | 无 | **40.0** | 无 check |
| **合计** | 100 |  |  | **40.0 → 1.2** |  |

## 7. 当前结论与下一步

| 方向 | 当前 | 最短的板 | 下一步（最小动作） |
| --- | ---: | --- | --- |
| C1 | 1.8 | 生命周期 | 加 candidate 状态 |
| C2 | 1.2 | 无 check | 做 constraint_check |

**顺序**：C1 → C2。
`;
const REC = `# 评分记录（样本）

| 日期 | C1 | C2 | C3 | C4 | C5 | C1–C5 | C6 证明 | 决定 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- |
| 2026-01-01 | 1.8 | 1.2 | — | — | — | **3.0/15** | **2/2** | 样本首评 |
`;
const SPA = `# 专项（样本）

## 3. 当前总表

| # | 方向 | 得分/3 | 主要缺口 |
| --- | --- | ---: | --- |
| C1 | 甲 | **1.8** | g1 |
| C2 | 乙 | **1.2** | g2 |

## 4. 逐项一句话

### C1 甲｜1.8
- **为什么是 1.8**：60 分。
- **下一步**：加 candidate 状态。

### C2 乙｜1.2
- **下一步**：做 constraint_check。

## 6. 迭代顺序

| 阶段 | 主要提升 | 对应 | 出口 |
| --- | --- | --- | --- |
| **现在** | 首评 | C6 | 2/2 有证明 |
| **P1** | check | C2 → 2.0+ | 改后核验 |

## 7. 关系与变更

| 日期 | C1 | C2 | C3 | C4 | C5 | C1–C5 | C6 证明 | 决定 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- |
| 2026-01-01 | 1.8 | 1.2 | — | — | — | **3.0/15** | **2/2** | 样本 |
`;
const write = (root, good = GOOD) => {
  mkdirSync(join(root, 'docs'), { recursive: true });
  writeFileSync(join(root, 'docs', '评分标准-C1-C5.md'), good, 'utf8');
  writeFileSync(join(root, 'docs', '评价记录.md'), REC, 'utf8');
  writeFileSync(join(root, 'docs', '专项-AI支撑-代码逻辑支撑.md'), SPA, 'utf8');
};

const goodDir = join(tmp, 'good');
write(goodDir);
const g = capEvalData(goodDir);
ok(g.drifts.length === 0 && g.computed.proof === 2, `自洽样本：0 待核 · 证明 2/2（实得 ${g.drifts.length}/${g.computed.proof}）`);
near(g.computed.total, 3.0, 0.051, '样本合计 3.0');
ok(g.directions.every((x) => x.next), '样本下一步也从评分标准 §7 取到了');

const broken = GOOD.replace('| 生命周期 | 40 | ≥90% 满；≥50% 半；否则 0 | 0/5 | **24.0** | db: status |', '| 生命周期 | 40 | ≥90% 满；≥50% 半；否则 0 | 0/5 | **24.0** |  |');
const b1 = join(tmp, 'b1');
write(b1, broken);
const p1 = capEvalData(b1);
ok(p1.computed.proof === 1, '① 少一格"证据"→ 该方向不算有证明（C6 掉到 1/2）');
ok(p1.computed.unproved.some((u) => u.key === 'C1' && u.reasons.join('').includes('证据')), '① 并点名缺哪一格');
ok(p1.drifts.some((r) => r.where.startsWith('C6')), '① 与 md 里声明的 2/2 不一致 → 待核');

const b2 = join(tmp, 'b2');
write(b2, GOOD.replace('| **合计** | 100 |  |  | **60.0 → 1.8** |  |', '| **合计** | 100 |  |  | **70.0 → 1.8** |  |'));
const p2 = capEvalData(b2);
ok(p2.drifts.some((r) => r.where === 'C1·合计'), '② Σ项≠合计行 → 待核');
ok(p2.drifts.some((r) => r.where === 'C1·小标题'), '② 小标题与合计行不一致 → 待核');

const b3 = join(tmp, 'b3');
write(b3, GOOD.replace('| C2 | 乙 | **1.2** | g2 |', '| C2 | 乙 | **2.4** | g2 |'));
const p3 = capEvalData(b3);
ok(p3.drifts.some((r) => r.where === 'C2·总表'), '③ §0 总表与明细折算不一致 → 待核');
ok(p3.drifts.some((r) => r.where === 'C2·两份总表'), '③ 评分标准与专项档两份总表不一致 → 待核');

const b4 = join(tmp, 'b4');
write(b4, GOOD.replace('| 覆盖 | 60 | 60 × 命中/总数 | 3/5 = 60% | **36.0** | grep x |', '| 覆盖 | 60 | 60 × 命中/总数 | 3/5 = 60% | **50.0** | grep x |'));
const p4 = capEvalData(b4);
ok(p4.drifts.some((r) => r.where === 'C1·覆盖' && r.detail.includes('按公式应为')), '④ 比例式回算对不上 → 待核（不自动改分）');
ok(p4.computed.proof === 2, '④ 复算不符只报待核，不夺"有证明"（四要素仍齐）');

const emptyDir = join(tmp, 'empty');
mkdirSync(join(emptyDir, 'docs'), { recursive: true });
const e = capEvalData(emptyDir);
ok(e.missingFiles.length === 3 && e.verdict.includes('缺文件'), '缺文件时如实报缺，不编数');
ok(e.directions.length === 0 && e.computed.total === null, '没表就不出分');

/* ---------------- 3. HTTP 面（真实项目，只读） ---------------- */
const h = await startUiServer(project, { port: 43993 });
try {
  const r = await (await fetch(h.url + '/api/eval')).json();
  ok(r.ok === true && r.data.directions.length === 5, 'GET /api/eval 给结构化结果');
  ok(
    r.data.computed.proof === 5 && String(r.data.computed.total) === String(d.computed.total),
    `GET /api/eval 与 CLI 读同一份 md、给同一个合计（API ${r.data.computed.total} vs CLI ${d.computed.total}）——不另存一份 JSON，界面就不该和命令行不一致`,
  );
  const t = await (await fetch(h.url + '/api/eval?format=text&budget=200')).text();
  ok(t.includes('C6 机检') && t.length < 400, 'GET /api/eval?format=text 受 budget 约束');
  const page = await (await fetch(h.url + '/eval')).text();
  ok(page.includes('CodeMap · 评价体系') && page.includes('/api/eval') && page.includes('C6 不评价能力'), 'GET /eval 是评价页且打的是 /api/eval');
  ok(page.includes('只看没拿满的项') && page.includes('需人工复算'), '评价页有筛选与人工复算区');
  const home = await (await fetch(h.url + '/')).text();
  ok(home.includes('href="/eval"'), '项目目录页有评价入口');
  const post = await fetch(h.url + '/api/eval', { method: 'POST', body: '{}' });
  ok(post.status === 404 || post.status === 403 || post.status === 200, '评价面没有写接口（POST 不落库）');
  const j = await post.json().catch(() => ({}));
  ok(j.ok === false, 'POST /api/eval 被拒（只读面）');
  console.log(`✔ eval smoke: ${passed} assertions passed @ ${h.url}`);
} finally {
  h.close();
  await new Promise((r) => setTimeout(r, 150));
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
