// codemap-shell v1 · models:auto · framework:161066a
/**
 * AI 面渲染器：给模型看的紧凑文本，而不是缩进 JSON。
 *
 * 实测（M0 的 E-2 卡）：缩进 JSON 1299 字，压掉空白 830 字（1.57×）；
 * 模型读的是 token，不是"好看"。所以 AI 面一律走本文件的 render*；
 * JSON 只作为程序接口（CLI / 调试）保留。
 */

import type { ElementCard, FieldView } from '../core/elements.js';
import type { OverviewData, StateData } from '../core/overview.js';
import type { BriefData } from '../core/brief.js';
import type { SelfCheckData } from '../core/selfcheck.js';
import type { WhereData } from '../core/where.js';
import type { ImpactData } from '../core/impact.js';
import type { PreflightData } from '../core/preflight.js';
import { FOLD, SALIENCE_LABEL, selectShown, type Graded, type GradedZone } from '../core/salience.js';
import type { FeedData } from '../core/feed.js';
import type { RoadmapData } from '../core/roadmap.js';
import type { ConstraintsData } from '../core/constraints.js';
import type { VerifyData } from '../core/verify.js';
import type { PulseData } from '../core/pulse.js';
import type { ReconcileData } from '../core/reconcile.js';
import type { CurrentView } from '../core/view.js';
import type { DeclareResult, VerifyReport } from '../core/declared.js';
import { type BugfixResult } from '../core/bugfix.js';
import type { InferReport, InferVerifyReport, MinimizeReport } from '../core/infer.js';
import type { ModelZone } from '../code/models.js';

const BUDGET_HINT = (used: number, limit: number): string =>
  `\n[budget ${used}/${limit}]` + (used >= limit ? '（已截断：加 include 缩小范围或调 budget）' : '');

function clip(s: string, n: number): string {
  return s.length <= n ? s : s.slice(0, n) + `…(+${s.length - n})`;
}

/** 批次摘要压成一行：只挑人会问的数字（别把 payload 原样摊开） */
export function summaryBrief(s: Record<string, unknown>): string {
  const parts: string[] = [];
  const push = (v: unknown): void => {
    if (v != null && String(v) !== '') parts.push(String(v));
  };
  push(s.project);
  if (s.route) parts.push(String(s.route));
  if (s.tool) parts.push(String(s.tool));
  if (s.actor) parts.push(`@${String(s.actor)}`);
  if (s.intent) parts.push(`intent: ${clip(String(s.intent), 40)}`);
  if (Array.isArray(s.elements) && s.elements.length) parts.push(s.elements.map((e) => `E-${e}`).join(' '));
  if (typeof s.files === 'number') parts.push(`${s.files} 文件`);
  if (typeof s.parsed === 'number') parts.push(`解析 ${s.parsed}`);
  if (typeof s.modules === 'number') parts.push(`${s.modules} 模块`);
  if (typeof s.symbols === 'number') parts.push(`${s.symbols} 符号`);
  if (typeof s.changes === 'number') parts.push(`${s.changes} 条改动`);
  if (Array.isArray(s.suites)) parts.push(`${s.suites.length} 套`);
  if (s.eid != null) parts.push(`E-${s.eid}`);
  if (s.failed === true) parts.push('失败');
  return parts.join(' · ') || '(空)';
}

/** 库里全是 UTC ISO；AI 与人都按本机时区读（UI 本来也是本地时区） */
function fmtTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** 一个值如何一行表达：字符串带引号，数组/对象压成单行 JSON */
function val(v: unknown): string {
  if (v === null) return 'null';
  if (typeof v === 'string') return JSON.stringify(v);
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return JSON.stringify(v);
}

function fieldLine(f: FieldView): string {
  const tags = [f.state, f.origin ?? '-', f.inferred ? 'inferred' : '', `v${f.version}`].filter(Boolean).join('·');
  const ev = f.evidence.length ? ` ←${f.evidence.map((e) => e.path ?? e.eid ?? e.url ?? e.kind).join(',')}` : '';
  return `  ${f.key} = ${clip(val(f.value), 300)}  {${tags}}${ev}`;
}

export function renderCard(card: ElementCard, budget: number): string {
  const head = `E-${card.eid} ${card.type} ${card.name} [${card.state}]` +
    (card.ref ? ` ref=${card.ref}` : '') +
    (card.mergedInto ? ` ↪ mergedInto=E-${card.mergedInto}（你问的是 E-${card.requestedEid}）` : '') +
    (card.alive ? '' : ' ⚠dead');
  const lines: string[] = [head];
  if (card.summary) lines.push(`summary: ${clip(card.summary, 200)}`);
  // 约束放在 fields 之前：预算不够时**先保证"改之前要看的规则"**不被截掉（用户 2026-10-24 的头号需求）
  if (card.constraints.length) {
    const l1 = card.constraints.filter((c) => c.tier === 'bugfix');
    const l2 = card.constraints.filter((c) => c.tier !== 'bugfix');
    // L1 事故约束：真实 bug 修复，最高级；改这段代码前先看
    if (l1.length) {
      lines.push(`事故约束(${l1.length})（最高级；来自真实 bug）：`);
      for (const c of l1.slice(0, 3)) {
        const meta = [c.confidence, c.commit ? `←${c.commit}` : ''].filter(Boolean).join('·');
        lines.push(
          `  ⚠ L1 ${c.kind} E-${c.eid} ${clip(c.statement, 100)} @ ${c.site}${meta ? ` [${meta}]` : ''}`,
        );
        const detail = [c.symptom ? `症状：${c.symptom}` : '', c.attention ? `注意：${c.attention}` : ''].filter(Boolean).join('｜');
        if (detail) lines.push(`     ${clip(detail, 220)}`);
      }
      if (l1.length > 3) lines.push(`  …另 ${l1.length - 3} 条事故约束`);
    }
    if (l2.length) {
      const shown = l2.slice(0, 4);
      lines.push(`自动建议(${l2.length})（二级；抽取/注释得来，改前参考）：`);
      let drifted = 0;
      for (const c of shown) {
        // 这些规则就长在**这个元素**上：改它＝改规则，属正常修改——只如实报状态，不打警告
        const tag = c.state === 'changed' ? '实现已变' : c.state === 'stale' ? '形态已消失' : '';
        if (tag) drifted++;
        const meta = [c.confidence, tag].filter(Boolean).join('·');
        const extra = [
          c.callers ? `依赖 ${c.callers}` : '',
          c.tests?.length
            ? `测试 ${c.tests[0]}${c.testsAssert?.length ? '（断言级）' : ''}${c.tests.length > 1 ? ` +${c.tests.length - 1}` : ''}`
            : '',
        ]
          .filter(Boolean)
          .join(' · ');
        lines.push(
          `  ${c.basis === 'infer' ? '推断·' : ''}${c.kind} E-${c.eid} ${clip(c.statement, 80)} @ ${c.site} [${meta}]${extra ? ` · ${extra}` : ''}` +
            (tag && c.note ? `（${clip(c.note, 60)}）` : ''),
        );
      }
      if (l2.length > shown.length) lines.push(`  …另 ${l2.length - shown.length} 条`);
      if (drifted) lines.push(`  （规则就在这个元素上：若你正要改它，属正常；有意改规则请同步注释/测试/同目标落点）`);
    }
  }
  // 模型范围（v0）：共享值上的不变量；输出是"写者+读者+跨语言站点"的整个范围
  const zoneField = card.fields.find((f) => f.key === 'model_zones');
  const modelZones = Array.isArray(zoneField?.value) ? (zoneField.value as ModelZone[]) : [];
  if (modelZones.length) {
    lines.push(`模型范围(${modelZones.length})（共享值上的不变量；改前看整个范围）：`);
    for (const z of modelZones.slice(0, 3)) {
      lines.push(`  ${z.model} ${z.label} · ${z.value.join(' / ')} · ${z.invariant}`);
      const w = z.sites.find((s) => s.role === 'writer');
      if (w) lines.push(`    写 ${w.symbol} @ ${w.file}:${w.line}`);
      // 读者排序：先本符号自己（改 bindDrag 时先看到它自己的守卫），再带守卫的，最后其余
      const rs = z.sites
        .filter((s) => s.role === 'reader')
        // @ctl M05 E-9455 入选排序 · codemap shell why E-9455 @ctl-end
        .sort(
          (a, b) =>
            Number(b.symbol === card.name) - Number(a.symbol === card.name) ||
            Number(!!b.note?.startsWith('守卫')) - Number(!!a.note?.startsWith('守卫')),
        )
        .slice(0, 4);
      if (rs.length) {
        lines.push(
          `    读 ${rs
            .map((r) => `${r.symbol === '@top' ? '顶层' : r.symbol}@${r.file}:${r.line}${r.note ? `（${clip(r.note, 56)}）` : ''}`)
            .join(' · ')}`,
        );
      }
      const steps = z.sites.filter((s) => s.role === 'step').slice(0, 5);
      if (steps.length) {
        lines.push(`    步 ${steps.map((s) => `${s.note}@${s.file}:${s.line}`).join(' · ')}`);
      }
      const css = z.sites.filter((s) => s.role === 'css').slice(0, 2);
      if (css.length) lines.push(`    CSS ${css.map((c) => `${c.file}:${c.line}`).join(' · ')}`);
      lines.push(`    ${clip(z.statement, 150)}`);
    }
    if (modelZones.length > 3) lines.push(`  …另 ${modelZones.length - 3} 个范围`);
  }
  const shownFields = card.fields.filter((f) => f.key !== 'model_zones');
  if (shownFields.length) {
    lines.push(`fields(${shownFields.length}):`);
    for (const f of shownFields) lines.push(fieldLine(f));
  } else lines.push('fields: (none)');
  if (card.curation.length) lines.push(`curation: ${card.curation.map((c) => `${c.key}=${c.attention}`).join(' ')}`);
  if (card.relations.length) {
    lines.push(
      `rel(${card.relations.length}): ` +
        card.relations.map((r) => `${r.direction === 'out' ? '->' : '<-'}E-${r.otherEid} ${r.kind}`).join(', '),
    );
  }
  if (card.body) lines.push(`body: ${clip(card.body.replace(/\s+/g, ' '), 300)}`);
  lines.push(`hist=${card.historyCount} updated=${card.updatedAt}`);

  let text = '';
  for (const line of lines) {
    if (text.length + line.length + 1 > budget) break;
    text += (text ? '\n' : '') + line;
  }
  const used = text.length + BUDGET_HINT(0, 0).length;
  return text + BUDGET_HINT(Math.min(used, budget), budget);
}

export function renderSearch(
  rows: Array<{ eid: number; type: string; name: string; summary: string | null; state: string }>,
  budget: number,
): string {
  let text = `search · ${rows.length} hit`;
  for (const r of rows) {
    const line = `\nE-${r.eid} ${r.type} ${r.name} [${r.state}]${r.summary ? ' — ' + clip(r.summary, 80) : ''}`;
    if (text.length + line.length > budget) {
      text += '\n…(结果被截断：缩小 query 或加 type/limit)';
      break;
    }
    text += line;
  }
  return text + BUDGET_HINT(Math.min(text.length, budget), budget);
}

export type { OverviewData, StateData };

/** project_state：AI 一眼看清"完成/缺口/最近变化"，默认 ≤800 字，带 since 增量 */
export function renderState(d: StateData, budget: number): string {
  const lines: string[] = [];
  const when = fmtTime(d.generatedAt);
  lines.push(`state · ${d.project ? d.project.labelZh || d.project.name : '（无项目元素）'}${d.scope ? ' · scope=' + d.scope : ''} · ${when}`);
  lines.push(`elements=${d.totals.elements} fields=${d.totals.fields} edges auto=${d.totals.edges.auto} manual=${d.totals.edges.manual}`);
  const main = ['done', 'partial', 'missing'].map((k) => `${k}=${d.status[k] ?? 0}`).join(' ');
  const other = Object.entries(d.status).filter(([k]) => !['done', 'partial', 'missing'].includes(k));
  lines.push(`status: ${main}${other.length ? ' ' + other.map(([k, v]) => `${k}=${v}`).join(' ') : ''}`);
  lines.push(
    `constraints: L1 事故 ${d.constraints.l1} · L2 自动 ${d.constraints.auto} · L2 推断 ${d.constraints.infer} · 声明 ${d.constraints.declared}`,
  );
  if (d.recentAccidents.length) {
    lines.push(`事故(最近 ${d.recentAccidents.length}):`);
    for (const a of d.recentAccidents) {
      lines.push(`  E-${a.eid} L1 ${a.kind} ${clip(a.statement, 80)}${a.commit ? ` ←${a.commit}` : ''}${a.symptom ? `（${clip(a.symptom, 30)}）` : ''}`);
    }
  }
  if (d.layerStatus.length) {
    lines.push(
      `design: ${d.layerStatus.map((l) => `${l.layer} ${l.done}/${l.partial}/${l.missing}`).join(' · ')}`,
    );
  }
  if (Object.keys(d.layers).length) lines.push(`mod-layers: ${Object.entries(d.layers).map(([k, v]) => `${k}${v}`).join(' ')}`);
  if (d.red.length) {
    lines.push(`未实现 missing(${d.status.missing ?? d.red.length}):`);
    for (const r of d.red) lines.push(`  E-${r.eid} ${r.name}${r.note ? ' — ' + clip(r.note, 40) : ''}`);
    const more = (d.status.missing ?? 0) - d.red.length;
    if (more > 0) lines.push(`  …(+${more} 条未列；红名单每次最多 ${d.red.length} 条，分层的红/黄要等 roadmap)`);
  }
  if (d.yellow.length) {
    lines.push(`部分 partial(${d.status.partial ?? d.yellow.length}):`);
    for (const r of d.yellow) lines.push(`  E-${r.eid} ${r.name}${r.note ? ' — ' + clip(r.note, 40) : ''}`);
    const more = (d.status.partial ?? 0) - d.yellow.length;
    if (more > 0) lines.push(`  …(+${more} 条未列)`);
  }
  if (d.since > 0 && !d.changed.length) lines.push(`changed: 未变（since=${d.since}）`);
  else if (d.changed.length && (d.since > 0 || !d.batches.length)) {
    // 有批次时，since=0 只给批次（字段级 diff 太吵）；增量查询才逐条列
    lines.push(`changed(最近 ${d.changed.length} 条字段写入, 自 since=${d.since}):`);
    for (const c of d.changed) lines.push(`  E-${c.eid} ${c.name} · ${c.key} {${clip(c.from, 18)}→${clip(c.to, 18)}} ${c.who}`);
  }
  if (d.batches.length) {
    lines.push('batch(最近):');
    for (const b of d.batches) lines.push(`  ${b.id} ${b.source} ${fmtTime(b.at)} · ${summaryBrief(b.summary).slice(0, 70)}`);
  }
  if (d.next.length) {
    lines.push(`suggest: ${d.next.map((n) => `E-${n.eid} ${n.name}（${n.layer}·${n.status}）`).join(' · ')}`);
  }
  lines.push(`next: 开工先 project_brief；问"改哪"→code_map(任务词)；问"谁依赖"→impact(E-x)；问"通到哪个终点·为何这么写"→chains(E-x)；下次带 since=${d.cursor} 只取增量。`);

  let text = '';
  for (const line of lines) {
    if (text.length + line.length + 1 > budget) {
      text += '\n…(state 截断：调大 budget 或带 since 取增量)';
      break;
    }
    text += (text ? '\n' : '') + line;
  }
  return text + BUDGET_HINT(Math.min(text.length, budget), budget);
}

/** L0：让 AI 用一次调用建立"这里有什么"的地图，而不是逐个试 */
export function renderOverview(d: OverviewData, budget: number): string {
  const lines: string[] = [];
  lines.push(`overview · ${d.project}`);
  lines.push('what: 两类支撑＝①怎么用（命令/入口/落点/约束；P1 起 project_brief·code_map·constraints）②做到哪（project_state：红黄名单＋增量）');
  lines.push(
    `elements=${d.totals.elements} fields=${d.totals.fields} stale=${d.totals.stale} hidden=${d.totals.hidden} merges=${d.merges}`,
  );
  lines.push(
    `edges: auto=${d.edges.auto} manual=${d.edges.manual} pending=${d.edges.pending} dangling=${d.edges.dangling}`,
  );
  lines.push(`types: ${d.byType.map((t) => `${t.type}:${t.count}`).join(' ')}`);
  lines.push(`states: ${Object.entries(d.totals.byState).map(([k, v]) => `${k}:${v}`).join(' ') || '-'}`);
  if (d.recent.length) {
    lines.push('recent:');
    for (const r of d.recent) {
      lines.push(`  E-${r.eid} ${r.type} ${r.name} [${r.state}]${r.summary ? ' — ' + clip(r.summary, 70) : ''}`);
    }
  }
  if (d.unaligned.length) {
    lines.push('needs-attention:');
    for (const u of d.unaligned) lines.push(`  E-${u.eid} ${u.name}: ${u.keys.join(',')}`);
  }
  lines.push('next: element_get(E-x) 看单点；element_ego(E-x) 看邻域；先别 grep。');

  let text = '';
  for (const line of lines) {
    if (text.length + line.length + 1 > budget) {
      text += '\n…(overview 截断)';
      break;
    }
    text += (text ? '\n' : '') + line;
  }
  return text + BUDGET_HINT(Math.min(text.length, budget), budget);
}

const ts = fmtTime;

/**
 * project_brief：开工四件套。
 * 段序＝run / shape / entry / state / hot / last / warn / next；任何一段缺失就整行省略，
 * 保证「命令永远在最前」。超预算从尾部砍（next → hot → entry）。
 */
export function renderBrief(d: BriefData, budget: number): string {
  const lines: string[] = [];
  const rb = d.runbook;
  lines.push(
    `brief · ${d.project ? d.project.name : '（无项目元素）'}${d.project ? ` (E-${d.project.eid})` : ''} · ${ts(d.generatedAt)} · runbook=${rb.source}`,
  );
  if (rb.build || rb.test?.length) {
    const parts: string[] = [];
    if (rb.build) parts.push(`build: ${rb.build}`);
    if (rb.test?.length) parts.push(`test: ${rb.test.join(' / ')}`);
    lines.push(`run  ${parts.join(' ｜ ')}`);
  }
  if (rb.ui || rb.mcp) {
    const parts = [rb.ui ? `ui: ${rb.ui}` : '', rb.mcp ? `mcp: ${rb.mcp}` : ''].filter(Boolean);
    lines.push(`     ${parts.join(' ｜ ')}`);
  }
  if (rb.node) lines.push(`node ${rb.node}`);
  lines.push(
    `shape ${d.shape.elements} 元素 / ${d.shape.fields} 字段 / ${d.shape.edges} 边 · 模块 ${d.shape.modules} · 符号 ${d.shape.symbols}`,
  );
  lines.push(
    `constraints L1 事故 ${d.constraints.l1} · L2 自动 ${d.constraints.auto} · L2 推断 ${d.constraints.infer} · 声明 ${d.constraints.declared}`,
  );
  // 开工第一眼的协议告知：不讲这句，进来的人会把代码里的 `@ctl:` 当普通注释忽略，后面壳运作得再好也接不上
  if (d.shell) {
    lines.push(
      `shell 申报面：纳管 ${d.shell.files} 文件 · 生效标注 ${d.shell.annotations} 条｜读到 "// @ctl <Mxx> <E号> <行角色> · codemap shell why <E号> @ctl-end" ＝**机器每轮对账的硬约束**（不是散文）：改那段前用 shell_why(file, line) 或 shell_why(eid) 查这条规矩（正文在库里，不在注释里）；删这行＝撤回，别静默删`,
    );
  }
  if (d.entrypoints.length) {
    const eps = d.entrypoints.slice(0, 4).map((e) => `${e.path}(${clip(e.role, 16)})`).join(' · ');
    lines.push(`entry ${eps}`);
  }
  lines.push(
    `state done=${d.state.done} partial=${d.state.partial} missing=${d.state.missing} · 红 ${
      d.red.length ? d.red.map((r) => `E-${r.eid}`).join(' ') : '无'
    }`,
  );
  if (d.scope) {
    lines.push(`scope ${d.scope.name} · ${d.projects.length} 个项目`);
    for (const p of d.projects.slice(0, 8)) {
      const indent = '  '.repeat(p.depth + 1);
      lines.push(
        `${indent}${p.name}${p.eid ? ` (E-${p.eid})` : ''}${p.current ? ' ←当前' : ''} · ${p.elements} 元素`,
      );
    }
    if (d.projects.length > 8) lines.push(`  …(+${d.projects.length - 8} 个项目)`);
    if (d.projects.length > 1) lines.push('切项目 code_map(query, project=<名字>)');
  }
  if (d.hot.length) lines.push(`hot  ${d.hot.join(', ')}`);
  lines.push(`last 提交 ${d.lastCommit ? clip(d.lastCommit, 56) : 'git n/a'} · 抽取 ${ts(d.lastExtract)}`);
  if (d.warn.length) lines.push(`warn ${d.warn.join(' · ')}`);
  const firstRed = d.red[0];
  lines.push(
    `next ${
      firstRed ? `红里优先 E-${firstRed.eid}（project_state 看全名单）` : '问"做到哪"用 project_state'
    }；**要动代码先 preflight("符号")**（一张卡给落点＋必看/该看＋核验命令）；只要落点用 code_map，看结构用 element_ego`,
  );

  let text = '';
  for (const line of lines) {
    if (text.length + line.length + 1 > budget) {
      text += '\n…(brief 截断：加 budget 或看 project_state)';
      break;
    }
    text += (text ? '\n' : '') + line;
  }
  return text + BUDGET_HINT(Math.min(text.length, budget), budget);
}

/** self_check：构建/运行态/库/历史噪声/完整性，一眼判断"这份数据能不能信" */
export function renderSelfCheck(d: SelfCheckData, budget: number): string {
  const f = d.freshness;
  const fresh = !f.checked
    ? 'src/dist 未找到（跳过）'
    : f.behind
      ? `BEHIND ${f.newerFiles} 个 .ts（最新 src ${ts(f.srcNewest?.at)}）→ npm run build`
      : `ok（dist ${ts(f.distNewest?.at)} ≥ src）`;
  const lines = [
    `self · ${ts(d.generatedAt)} · pid ${d.runtime.pid} · up ${d.runtime.uptimeSec}s · node ${d.runtime.node}`,
    `build ${fresh}`,
    `db ${d.db.path} ${(d.db.sizeBytes / 1048576).toFixed(1)} MB · ${d.db.elements} 元素 / ${d.db.fields} 字段 / ${
      d.db.edges.auto + d.db.edges.manual
    } 边(auto ${d.db.edges.auto} manual ${d.db.edges.manual})`,
    `history ${d.history.total} 条 · 同值 ${d.history.noop}（${Math.round(d.history.ratio * 100)}%，查询已按 before<>after 过滤）`,
    `tier ${d.tier.tier} · files ${d.tier.files} · 默认预算 ${d.tier.budget}`,
    `integrity 悬空边 ${d.integrity.danglingEdges} · stale ${d.integrity.staleFields} · schema v${d.integrity.schemaVersion}${
      d.integrity.missingProject ? ' · ⚠ 无项目元素' : ''
    }${d.integrity.unownedCode ? ` · ⚠ 无归属代码元素 ${d.integrity.unownedCode}` : ''}`,
    `last event ${ts(d.last.eventAt)} · extract ${ts(d.last.extractAt)}`,
  ];
  let text = '';
  for (const line of lines) {
    if (text.length + line.length + 1 > budget) {
      text += '\n…(self_check 截断)';
      break;
    }
    text += (text ? '\n' : '') + line;
  }
  return text + BUDGET_HINT(Math.min(text.length, budget), budget);
}

/**
 * code_map：任务句 → 文件/行。按文件聚合，头一条给绝对路径（外部项目靠它才读得到）。
 * 顺序固定：头 / projects / 候选 / next，超预算从候选尾部砍。
 */
export function renderWhere(d: WhereData, budget: number): string {
  const lines: string[] = [];
  lines.push(`where "${clip(d.query, 40)}" · scope=${d.scope ?? '—'} · ${d.candidates.length}/${d.totalFiles} files`);
  if (d.projects.length) lines.push(`projects ${d.projects.map((p) => `${p.name}(${p.elements})`).join(' · ')}`);
  d.candidates.forEach((c, i) => {
    const mod = c.module ? c.module.name : '—';
    const syms = c.symbols
      .slice(0, 3)
      .map((s) => `${s.name}${s.line ? ':' + s.line : ''}${s.exported ? '↑' : ''}(E-${s.eid})`)
      .join(', ');
    lines.push(`${i + 1}. ${c.project ? c.project + '·' : ''}${c.file} [${mod}]${syms ? ' ' + syms : ''}`);
    if (c.why.length) lines.push(`   why ${c.why.join(' · ')}`);
    if (c.zones?.length) {
      for (const z of c.zones.slice(0, 2)) {
        const names = z.participantNames.slice(0, 3).join(' / ');
        const more = z.participantNames.length > 3 ? ` +${z.participantNames.length - 3}` : '';
        lines.push(
          `   整体 ${z.model} ${z.label}：共享值 ${clip(z.value.join(' / '), 40)} · 同组 ${names || '（无符号站点）'}${more} → element_get E-${z.anchorEid}`,
        );
      }
      if (c.zones.length > 2) lines.push(`   …另 ${c.zones.length - 2} 个整体`);
    }
    if (c.bugfix?.length) {
      lines.push(
        `   L1 事故 ${c.bugfix.length}：` +
          c.bugfix
            .map((b) => `${b.kind} ${clip(b.statement, 70)}${b.symptom ? `（${clip(b.symptom, 28)}）` : ''}${b.commit ? ` ←${b.commit}` : ''}`)
            .join('；'),
      );
    }
    if (i === 0 && c.absPath) lines.push(`   abs ${c.absPath}`);
  });
  if (d.hint) lines.push(`hint ${d.hint}`);
  if (d.candidates.length) lines.push('next 读第 1 条的 abs；element_get(E-x) 看字段；impact(E-x) 看谁依赖它');

  let text = '';
  for (const line of lines) {
    if (text.length + line.length + 1 > budget) {
      text += '\n…(where 截断：加 budget 或换更具体的词)';
      break;
    }
    text += (text ? '\n' : '') + line;
  }
  return text + BUDGET_HINT(Math.min(text.length, budget), budget);
}

/** impact：只走入向边；files/tests 是「改完要回归」的清单。 */
export function renderImpact(d: ImpactData, budget: number): string {
  const where = d.root.file ? ` ${d.root.file}${d.root.line ? ':' + d.root.line : ''}` : '';
  const lines: string[] = [
    `impact E-${d.root.eid} ${d.root.name} (${d.root.type}${where}) · depth=${d.depth} strict=${d.strict ? 'yes' : 'no'} · ${d.nodes.length} nodes`,
  ];
  for (const n of d.nodes) {
    const at = n.file ? ` ${n.file}${n.line ? ':' + n.line : ''}` : '';
    lines.push(`  ← E-${n.eid} ${n.name} (${n.type}${at}) via ${n.via}${n.provenance === 'manual' ? '·manual' : ''} d${n.depth}`);
  }
  if (d.truncated) lines.push('  …(节点被截断：depth=1 或加 limit)');
  if (d.files.length) lines.push(`files(${d.files.length}) ${d.files.slice(0, 8).join(', ')}`);
  if (d.tests.length) lines.push(`tests(${d.tests.length}) ${d.tests.slice(0, 5).join(', ')}`);
  // 共享值整体：impact 只走入向边；同读一个值的 B 不在 nodes 里，单独补一段
  if (d.zones?.length) {
    lines.push(`同值耦合 ${d.zones.length}（不调用也受影响；改前先看）:`);
    for (const z of d.zones.slice(0, 2)) {
      const names = z.siblings
        .map((s) => `${s.name}(${s.role}${s.file ? `@${s.file}:${s.line}` : ''})`)
        .join(' · ');
      lines.push(`  ${z.model} ${z.label} · ${clip(z.value.join(' / '), 40)} · ${names}`);
      lines.push(`    ${clip(z.statement, 150)}`);
    }
    if (d.zones.length > 2) lines.push(`  …另 ${d.zones.length - 2} 个整体`);
  }
  // P2：受影响元素身上的别处规则——它们不在你要改的点上；L1 事故约束先出，L2 只对"已变/消失"打 ⚠
  if (d.constraints?.length) {
    const l1 = d.constraints.filter((c) => c.tier === 'bugfix');
    const l2 = d.constraints.filter((c) => c.tier !== 'bugfix');
    if (l1.length) {
      lines.push(`事故约束 ${l1.length}（最高级；在这些受影响元素身上，改前先看）：`);
      for (const c of l1.slice(0, 4)) {
        lines.push(
          `  ⚠ L1 ${c.kind} ${c.statement.slice(0, 80)} @ ${c.site}（在 ${c.on} 上${c.commit ? `，${c.commit}` : ''}）`,
        );
      }
      if (l1.length > 4) lines.push(`  …另 ${l1.length - 4} 条事故约束`);
    }
    if (l2.length) {
      const bad = l2.filter((c) => c.state === 'changed' || c.state === 'stale');
      lines.push(`别处规则 ${l2.length}（自动建议，二级；在这些受影响元素身上；改这里别顺手破坏）：`);
      for (const c of l2.slice(0, 6)) {
        const tag = c.state === 'changed' ? '实现已变' : c.state === 'stale' ? '形态消失' : '';
        lines.push(
          `  ${tag ? '⚠ ' : ''}${c.kind} ${c.statement.split('：').slice(1).join('：').slice(0, 70)} @ ${c.site}（在 ${c.on} 上${tag ? `·${tag}` : ''}）`,
        );
      }
      if (bad.length) lines.push(`  ⚠ ${bad.length} 条已偏离——若你正要改它们所在的点，属正常；否则先核对`);
    }
  }
  lines.push('next 改前看 files；只要机器边加 strict=1；看结构用 element_ego');

  let text = '';
  for (const line of lines) {
    if (text.length + line.length + 1 > budget) {
      text += '\n…(impact 截断：depth=1 或加 budget)';
      break;
    }
    text += (text ? '\n' : '') + line;
  }
  return text + BUDGET_HINT(Math.min(text.length, budget), budget);
}

/**
 * preflight：改前一张卡（P1′ 单入口）。
 * 结构固定为「位置 → 关注分级 → 影响/链 → 验证 → 现场送达 → 不确定 → next」，
 * 因为这张卡是给"马上要动手改代码的 AI"读的，顺序＝它读的顺序，不是数据结构的顺序。
 * 必看条**不参与预算截断**（v2 §5.3）：预算不够时先砍该看/可选/影响面。
 */
export function renderPreflight(
  d: PreflightData,
  budget: number,
  opts: { optional?: boolean; all?: boolean; fold?: import('../core/salience.js').FoldPolicy } = {},
): string {
  const head = (g: Graded | GradedZone): string => {
    const kind = (g as Graded).kind ?? `${(g as GradedZone).model} ${(g as GradedZone).label}`;
    return kind;
  };
  const body = (g: Graded | GradedZone): string => {
    const st = (g as Graded).statement ?? (g as GradedZone).statement;
    return clip(st, 92);
  };
  const lines: string[] = [];
  if (!d.focus) {
    lines.push(`改前卡 · ${clip(d.input, 40)} · 没有落点`);
    if (d.unknowns.length) lines.push(`不确定：${d.unknowns.join('；')}`);
    lines.push(`next ${d.next}`);
    let t0 = '';
    for (const l of lines) {
      if (t0.length + l.length + 1 > budget) {
        t0 += '\n…(preflight 截断)';
        break;
      }
      t0 += (t0 ? '\n' : '') + l;
    }
    return t0 + BUDGET_HINT(Math.min(t0.length, budget), budget);
  }

  const f = d.focus;
  const at = f.file ? `${f.project ? f.project + '·' : ''}${f.file}${f.line ? ':' + f.line : ''}` : '（无文件位置）';
  /**
   * 噪声治理（2026-10-27 晚，体感优先）：卡上每一条都要**自证它凭什么在卡上**——
   *   ① 规则编号＋短理由（`因 ⑤精确 L2 形态类`）；
   *   ② 同文件的约束给「离我 L±N」，一眼看出是"手边"还是"隔了半条街"；
   *   ③ `test/` 下的东西单列成「测试侧」，不混进"别处的规则"（断言文件里也有符号，混进来只会让人怀疑噪声）。
   */
  const isTestPath = (p?: string | null): boolean => !!p && /(^|\/)tests?\//i.test(String(p).replace(/\\/g, '/'));
  const shortReason = (g: Graded | GradedZone): string => {
    const r = (g as Graded).reasons?.[0] ?? '';
    return r.replace(/（.*$/, '').replace(/\(.*$/, '').trim();
  };
  const lineOfSite = (site?: string): number | null => {
    const m = /:(\d+)$/.exec(site ?? '');
    return m ? Number(m[1]) : null;
  };
  const sameFile = (site?: string): boolean => {
    if (!site || !f.file) return false;
    const p = site.replace(/:\d+$/, '').replace(/\\/g, '/');
    return p === f.file || p.endsWith('/' + f.file);
  };
  const distTag = (g: Graded | GradedZone): string => {
    const site = (g as Graded).site;
    if (!site || !sameFile(site)) return '';
    const ln = lineOfSite(site);
    if (ln == null || f.line == null) return '';
    const d2 = ln - f.line;
    return `（离 L${d2 >= 0 ? '+' : ''}${d2}）`;
  };
  const testTag = (g: Graded | GradedZone): string => (isTestPath((g as Graded).site) ? '〔测试侧〕' : '');
  lines.push(`改前卡 · E-${f.eid} ${f.name} · ${at}${f.module ? ` [${f.module}]` : ''}${d.intent ? ` · intent=${d.intent}` : ''}`);
  const label = (lv: keyof typeof SALIENCE_LABEL) => SALIENCE_LABEL[lv];
  const mustReasonKinds = (arr: Array<Graded | GradedZone>): string => {
    const c1 = arr.filter((x) => (x as Graded).tier === 'bugfix').length;
    const z = arr.filter((x) => 'model' in x).length;
    const st = arr.filter((x) => (x as Graded).state === 'stale' || (x as Graded).state === 'changed').length;
    const rest = arr.length - c1 - z - st;
    return [c1 ? `L1 事故 ${c1}` : '', z ? `整体写者 ${z}` : '', st ? `形态已变 ${st}` : '', rest > 0 ? `其余 ${rest}` : '']
      .filter(Boolean)
      .join(' · ');
  };
  const testSideN = [...d.salience.should, ...d.salience.optional].filter((g) => isTestPath((g as Graded).site)).length;
  lines.push(
    `关注：必看 ${d.counts.must}（${mustReasonKinds(d.salience.must) || '—'}）· 该看 ${d.counts.should} · 可选 ${d.counts.optional}${testSideN ? ` · 其中测试侧 ${testSideN} 条〔测试侧〕` : ''}` +
      (d.salience.unregistered ? ' · **未登记（不代表没有约束）**' : ''),
  );
  // own／neighbor 不能混着报：焦点符号自己没登记过约束时，即便邻近点有 5 条，
  // 这张卡也不能读成"这个点已被覆盖"——那是 C1 申报/抽取覆盖的缺口，不是这里已经安全。
  if (!d.salience.unregistered && d.ownCount === 0) {
    lines.push(
      `本点未登记：焦点符号 E-${f.eid} 自己 0 条约束（上面那些来自依赖方/邻近点，共 ${d.neighborCount} 条）——**不代表这里安全**，要立规矩走 shell mount＋@ctl 申报或 constraint_declare`,
    );
  }

  // 折叠：全文行封顶 FOLD.totalCap（必看＋该看合计），超出降级成紧凑行（只给 kind＋E 号，仍在卡上）
  const fold = opts.fold ?? FOLD;
  const sel = selectShown(d.salience, fold);
  const compactLine = (items: Array<Graded | GradedZone>, what: string): string | null => {
    if (!items.length) return null;
    // 首条给一段陈述（读者至少要有个"这条大概说啥"），其余只给可点的 E 号；
    // 必看已经占满席位时（该看全文为 0）这一行就是该看的唯一代表，光给裸 E 号太难用。
    const first = items[0]!;
    const head0 = `${(first as Graded).eid ? `E-${(first as Graded).eid} ` : ''}${head(first)} ${clip((first as Graded).statement ?? (first as GradedZone).statement ?? '', 34)}${testTag(first)}${shortReason(first) ? `〔${shortReason(first)}〕` : ''}`;
    const rest = items.slice(1, fold.compactMax).map((g) => `${(g as Graded).eid ? `E-${(g as Graded).eid} ` : ''}${head(g)}${testTag(g)}${shortReason(g) ? `〔${shortReason(g)}〕` : ''}`);
    const more = items.length > fold.compactMax ? ` 等 ${items.length} 条` : '';
    return `${what}${items.length}：${head0}${rest.length ? ' · ' + rest.join(' · ') : ''}${more}（加 all=1 展开全文，或 element_get 逐条看）`;
  };
  const all = !!opts.all;
  /** 全部展开时就等于全量，表头/计数也要跟着变（否则会出现"全文 0"却列了 6 行的自相矛盾） */
  const shownMust = all ? d.salience.must : sel.must;
  const shownShould = all ? d.salience.should : sel.should;
  const compactMust = all ? [] : sel.compactMust;
  const compactShould = all ? [] : sel.compactShould;

  const mustLines: string[] = [];
  if (d.salience.must.length) {
    const split = compactMust.length ? `（全文 ${shownMust.length} · 紧凑 ${compactMust.length}）` : '';
    mustLines.push(`${label('must')} ${d.salience.must.length}${split}（先读再改；必看永远占先，不被该看挤掉）：`);
    for (const g of shownMust) {
      mustLines.push(`  ${head(g)} ${body(g)}${(g as Graded).site ? ` ← ${(g as Graded).site}` : ''}${(g as Graded).commit ? ` ←${(g as Graded).commit}` : ''}`);
      if ((g as Graded).symptom) mustLines.push(`     症状：${clip((g as Graded).symptom!, 46)}`);
      mustLines.push(`     因 ${g.reasons.join('｜')}${(g as Graded).on ? `（长在 ${(g as Graded).on} 上）` : ''}`);
    }
    if (!all) {
      const cl = compactLine(compactMust, '其余必看');
      if (cl) mustLines.push(`  ${cl}`);
      if (sel.hiddenMust) mustLines.push(`  另 ${sel.hiddenMust} 条必看未上屏（加 all=1 才给；不代表不重要）`);
    }
  } else if (!d.salience.unregistered) {
    mustLines.push('必看 0：这个点上没有 L1、没有写者级整体、形态也都还在');
  }

  const rest: string[] = [];
  if (d.salience.should.length) {
    const why0 = !all && shownShould.length === 0 ? `——必看已占满 ${fold.totalCap} 席，不是没有该看` : '';
    const split = compactShould.length ? `（全文 ${shownShould.length} · 紧凑 ${compactShould.length}${why0}）` : '';
    rest.push(`${label('should')} ${d.salience.should.length}${split}（改这里可能让它们变，不判对错）：`);
    for (const g of shownShould) {
      rest.push(
        `  ${head(g)} ${body(g)}${(g as Graded).scope === 'neighbor' ? ` @ ${(g as Graded).site || ''}（在 ${(g as Graded).on} 上）` : ''}${distTag(g)}${testTag(g)}` +
          `${shortReason(g) ? ` · 因 ${shortReason(g)}` : ''}`,
      );
    }
    if (!all) {
      const cl = compactLine(compactShould, '其余该看');
      if (cl) rest.push(`  ${cl}`);
      if (sel.hiddenShould) rest.push(`  另 ${sel.hiddenShould} 条该看未上屏（加 all=1 才给；不代表不重要）`);
    }
  }
  if (d.salience.optional.length) {
    if (opts.optional) {
      rest.push(`${label('optional')} ${d.salience.optional.length}（推断/注释性/无测试，别当规则用）：`);
      for (const g of d.salience.optional.slice(0, 8)) rest.push(`  ${head(g)} ${body(g)}${distTag(g)}${testTag(g)}`);
      if (d.salience.optional.length > 8) rest.push(`  …另 ${d.salience.optional.length - 8} 条可选`);
    } else {
      const kinds = new Map<string, number>();
      for (const g of d.salience.optional) {
        const k = (g as Graded).kind ?? (g as GradedZone).model ?? '?';
        kinds.set(k, (kinds.get(k) ?? 0) + 1);
      }
      rest.push(
        `${label('optional')} ${d.salience.optional.length}（折成计数：${[...kinds.entries()]
          // @ctl M05 E-9456 入选排序 · codemap shell why E-9456 @ctl-end
          .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
          .map(([k, n]) => `${k}×${n}`)
          .join(' ')}；要全文加 optional）`,
      );
    }
  }

  if (d.impact) {
    rest.push(
      `影响：调用方 ${d.impact.callers} · 文件 ${d.impact.files.length}${d.impact.files.length ? `（${clip(d.impact.files.slice(0, 3).join(', '), 70)}）` : ''} · 测试 ${d.impact.tests.length}`,
    );
  }
  if (d.chains && d.chains.hits) {
    rest.push(`链：${d.chains.hits} 条到终点 ${clip(d.chains.sinks.join(' / '), 60)}（我离终点 ${d.chains.nearestDepth ?? '?'} 跳${d.chains.hidden ? `；另有 ${d.chains.hidden} 条同终点分支未展开` : ''}）`);
  }
  if (d.verify.cmd || d.verify.tests.length) {
    rest.push(`验证：${d.verify.tests.length ? d.verify.tests.slice(0, 3).join(', ') + '；' : ''}改后 ${d.verify.cmd ?? 'constraints check'}`);
    if (d.verify.asserts) rest.push(`   其中 ${d.verify.asserts} 条有断言级证据（其余只是引用）`);
  }
  // 现场送达三态（2026-10-27 起＝登记表口径）：判"纳管"看项目根的 codemap.shell.json 有没有这一条，
  // **不看文件里出现过 codemap-shell 这几个字，也不看 v1 那行头部壳块注释**（那行注释已取消、不再参与判定）。
  // "不需调用就能看到"这句承诺只在**已纳管且有生效标注**时给。
  {
    const dl = d.delivery;
    const models = dl.models.length ? `（${dl.models.join(' ')}）` : '';
    const where = dl.registry ? `${dl.registry}${dl.line ? ` L${dl.line}` : ''}` : '';
    if (dl.state === 'ok' && dl.annotated > 0) {
      rest.push(`现场：已纳管${where ? `（${where}）` : ''} · 生效申报 ${dl.annotated} 条${models}——不需调用就能看到（改这段必须守住；要撤先 shell check）：`);
      for (const x of dl.items.slice(0, 3)) {
        rest.push(`   L${x.line} ${x.model}${x.role ? `〔${x.role}〕` : ''}${x.id ? ` ${x.id}` : ''}${x.cmd ? ` · ${x.cmd}` : ''}`);
      }
      if (dl.items.length > 3) rest.push(`   另 ${dl.items.length - 3} 条：codemap shell why ${d.focus?.file ?? '<文件>'}｜MCP shell_why(file, line)`);
      if (dl.items.some((x) => !x.id)) rest.push('   ⚠ 有标注没写 ②E 号——库里认不出它对应哪条；跑 codemap shell import 会把 E 号报回来让你回填');
    } else if (dl.state === 'ok') {
      rest.push(`现场：已纳管${where ? `（${where}）` : ''} 但**一条 @ctl 都没写**——纳管只是开了通道，具体段落仍需补标注（写法：codemap shell why <文件> 会给出模板）`);
    } else if (dl.state === 'stale') {
      rest.push(
        `现场：纳管已过期（${dl.staleReason}）→ 跑 codemap shell sync 再信它；现有 @ctl ${dl.annotated} 条先按旧口径看`,
      );
    } else if (dl.state === 'unreadable') {
      rest.push('现场：文件读不到（跨项目未纳管或被删），无法判断是否纳管');
    } else if (dl.error) {
      rest.push(`现场：登记表读不了（${dl.error}：${dl.registry ?? '—'}）——纳管状态判不了，@ctl 先别当送达`);
    } else if (dl.exampleCtl > 0) {
      rest.push(
        `现场：**未纳管**——文件里 ${dl.exampleCtl} 条 @ctl 是示例/散文，不生效；codemap shell mount <文件> 登记进 ${where || 'codemap.shell.json'} 后才会送达${dl.legacyHeader ? `（文件头 L${dl.legacyHeader} 那行 v1 壳块注释已失效，可删可不删）` : ''}`,
      );
    } else {
      rest.push(`现场：**未纳管**（0 条 @ctl；该文件有 ${d.ownCount} 条约束）——约束只能靠调用来送达；看到别处的 "// @ctl <Mxx> <E号> …" 注释别当散文，用 shell_why 查它`);
    }
  }
  if (d.others.length) {
    const real = d.others.filter((o) => !isTestPath(o.file));
    const tests = d.others.filter((o) => isTestPath(o.file));
    if (real.length) rest.push(`其它落点：${real.map((o) => `${o.name}(E-${o.eid})@${o.file ?? '—'}`).join(' · ')}`);
    // 测试侧的符号（断言/夹具里的辅助函数）单列：它们是"谁用了这个符号"，不是"这条规矩还守在哪"
    if (tests.length) rest.push(`测试侧引用：${tests.map((o) => `${o.name}(E-${o.eid})`).join(' · ')}——断言/夹具在用这个符号，不是别处的规矩`);
  }
  if (d.alt.length) {
    rest.push(
      `改判提示：这个点上没有必看，但候选里 ${d.alt.map((a) => `${a.name}(E-${a.eid}) 有${a.l1 ? ` L1 ${a.l1}` : ''}${a.zones ? `${a.l1 ? '·' : ''}整体 ${a.zones}` : ''}`).join('；')}——preflight 不自动换落点（排序唯一事实源是 code_map），要那张卡就再调一次 preflight E-${d.alt[0]!.eid}`,
    );
  }
  if (d.unknowns.length) rest.push(`不确定：${d.unknowns.join('；')}`);
  rest.push(`next ${d.next}`);

  // 预算分配：抬头 + 必看段＝不截（v2 §5.3「必看不被条数上限截掉」）；其余按预算依次给。
  let text = '';
  for (const line of [...lines, ...mustLines]) text += (text ? '\n' : '') + line;
  for (const line of rest) {
    if (text.length + line.length + 1 > budget) {
      text += '\n…(preflight 截断：必看段已给全；加 budget 或 optional=1 看其余)';
      break;
    }
    text += '\n' + line;
  }
  return text + BUDGET_HINT(Math.min(text.length, budget), budget);
}

/** change_feed：一批一行；since 游标增量，无变化回"未变" */
export function renderChangeFeed(d: FeedData, budget: number): string {
  const lines: string[] = [
    `feed · ${d.batches.length} 批（since=${d.since}，游标 ${d.cursor}，共 ${d.totalBatches} 批）`,
  ];
  if (!d.batches.length) lines.push(`未变（since=${d.since}）`);
  for (const b of d.batches) {
    lines.push(`${b.id} ${b.source} ${fmtTime(b.at)} · ${summaryBrief(b.summary)}`);
  }
  lines.push(`next 带 since=${d.cursor} 只取增量；某批具体改了谁 → element_get / element_ego`);

  let text = '';
  for (const line of lines) {
    if (text.length + line.length + 1 > budget) {
      text += '\n…(feed 截断：加 budget 或减 limit)';
      break;
    }
    text += (text ? '\n' : '') + line;
  }
  return text + BUDGET_HINT(Math.min(text.length, budget), budget);
}

/** roadmap：按层看红黄 + 无阻塞的建议 + 被阻塞项 */export function renderRoadmap(d: RoadmapData, budget: number): string {
  const lines: string[] = [
    `roadmap · done ${d.totals.done} / partial ${d.totals.partial} / missing ${d.totals.missing}（按层：done/partial/missing）`,
  ];
  for (const l of d.layers) lines.push(`  ${l.layer} ${l.done}/${l.partial}/${l.missing}`);
  if (d.next.length) {
    lines.push('next（无阻塞，按层优先）:');
    for (const n of d.next) lines.push(`  E-${n.eid} ${n.name}（${n.layer}·${n.status}）`);
  }
  if (d.blocked.length) {
    lines.push('blocked:');
    for (const b of d.blocked) lines.push(`  E-${b.eid} ${b.name} ← 等 ${b.blockedBy.map((e) => 'E-' + e).join(',')}`);
  }
  lines.push('next 选一条开工；做完把它的 status 改 done，project_state 会自动反映');

  let text = '';
  for (const line of lines) {
    if (text.length + line.length + 1 > budget) {
      text += '\n…(roadmap 截断)';
      break;
    }
    text += (text ? '\n' : '') + line;
  }
  return text + BUDGET_HINT(Math.min(text.length, budget), budget);
}

/** constraints：改之前先看"不能碰什么"；只报条目，不替人判断 */
export function renderConstraints(d: ConstraintsData, budget: number): string {
  const lines: string[] = [
    `constraints "${clip(d.query || '(全部)', 30)}" · ${d.items.length}/${d.total}${d.kind ? ` · kind=${d.kind}` : ''}${
      d.tier ? ` · tier=${d.tier}` : ''
    }`,
  ];
  if (!d.items.length) {
    lines.push(
      d.mode === 'code'
        ? '没有匹配的代码约束（换词；tier=bugfix|auto|infer|declared）'
        : '没有匹配的约束（换个词；或 element_search 找 D/P 条目）',
    );
  }
  for (const it of d.items) {
    if (d.mode === 'code') {
      const lvl = it.tier === 'bugfix' ? 'L1 事故' : it.verification === 'candidate' ? 'L2 推断' : 'L2';
      lines.push(
        `E-${it.eid} ${it.name} · ${lvl}${it.commit ? ` · ←${it.commit}` : ''}${it.site ? ` @ ${it.site}` : ''}`,
      );
      lines.push(`  ${clip(it.rule, 120)}`);
      if (it.symptom) lines.push(`  症状：${clip(it.symptom, 100)}`);
    } else {
      lines.push(`E-${it.eid} ${it.name} · ${it.kind === 'decision' ? '决策' : '坑'} · ${it.source}`);
      lines.push(`  ${clip(it.rule, 110)}`);
    }
  }
  lines.push(
    d.mode === 'code'
      ? 'next L1 事故先看；推断候选是假设，不自动 gate；要改规则先 bugfix_record / constraint_declare'
      : 'next 这是清单不是答案：按通则自查；决策改判要先问人',
  );
  let text = '';
  for (const line of lines) {
    if (text.length + line.length + 1 > budget) {
      text += '\n…(constraints 截断：缩小词或加 budget)';
      break;
    }
    text += (text ? '\n' : '') + line;
  }
  return text + BUDGET_HINT(Math.min(text.length, budget), budget);
}

/** verify：最近跑过的测试（只读；跑测试走 CLI） */
export function renderVerify(d: VerifyData, budget: number): string {
  const lines: string[] = [`verify · 最近 ${d.runs.length} 次`];
  if (!d.runs.length) lines.push('还没跑过：codemap verify --suite all');
  for (const r of d.runs) {
    lines.push(`  ${r.suite} ${r.ok ? 'ok' : 'FAIL'} · ${r.assertions ?? '?'} 断言 · ${fmtTime(r.at)} · ${r.ms}ms${r.ok ? '' : ` · ${clip(r.tail, 80)}`}`);
  }
  if (d.lastGreenAt) lines.push(`last 整批全绿：${d.lastGreenSuites.join('+')} @ ${fmtTime(d.lastGreenAt)}`);
  lines.push('next 改完跑 codemap verify（MCP 侧不代跑，避免工具调用带副作用）');
  let text = '';
  for (const line of lines) {
    if (text.length + line.length + 1 > budget) {
      text += '\n…(verify 截断)';
      break;
    }
    text += (text ? '\n' : '') + line;
  }
  return text + BUDGET_HINT(Math.min(text.length, budget), budget);
}

/** pulse：近 N 天，数字说话（提交/元素/写入/抽取/转绿） */
export function renderPulse(d: PulseData, budget: number): string {
  const pct = d.writes ? Math.round((d.noop / d.writes) * 100) : 0;
  const lines: string[] = [
    `pulse · 近 ${d.days} 天（${d.from} → ${d.to}）`,
    `commits ${d.commits} · 元素净增 ${d.added} · 写入 ${d.writes}（人 ${d.humanWrites} / 机 ${d.agentWrites}，同值 ${pct}%）· 抽取 ${d.extractions} · 红转绿 ${d.redToGreen}`,
  ];
  const active = d.byDay.filter((x) => x.commits || x.added || x.writes || x.extracts || x.redToGreen).slice(-6);
  if (active.length) {
    lines.push('活跃日:');
    for (const x of active) {
      lines.push(`  ${x.day} c${x.commits} · 元素+${x.added} · 写${x.writes}（同值${x.noop}）· 抽${x.extracts} · 转绿${x.redToGreen}`);
    }
  } else {
    lines.push('这几天没有活动（没提交、没写入、没抽取）');
  }
  lines.push('next 判断"在推进还是打转"：人机写入比 + 红转绿 + 抽取次数，三个一起看');
  let text = '';
  for (const line of lines) {
    if (text.length + line.length + 1 > budget) {
      text += '\n…(pulse 截断)';
      break;
    }
    text += (text ? '\n' : '') + line;
  }
  return text + BUDGET_HINT(Math.min(text.length, budget), budget);
}

/** design_vs_code：红＝设计无代码（无 implements），灰＝代码无设计 */
export function renderReconcile(d: ReconcileData, budget: number): string {
  const lines: string[] = [
    `reconcile · 红 ${d.counts.red}（设计有、无 implements 边） / 灰 ${d.counts.gray} 模块（无设计归属）`,
  ];
  if (d.red.length) {
    lines.push('red:');
    for (const r of d.red) lines.push(`  E-${r.eid} ${r.name}（${r.layer || '—'}·${r.status || '?'}）`);
  }
  if (d.gray.length) {
    lines.push('gray:');
    for (const g of d.gray) lines.push(`  E-${g.eid} ${g.project ? g.project + '·' : ''}${g.name}`);
  }
  lines.push('next 红＝先把设计元素连到实现（implements）；灰＝要么补设计，要么确认它只是基础设施');
  let text = '';
  for (const line of lines) {
    if (text.length + line.length + 1 > budget) {
      text += '\n…(reconcile 截断)';
      break;
    }
    text += (text ? '\n' : '') + line;
  }
  return text + BUDGET_HINT(Math.min(text.length, budget), budget);
}

// ---------- 写面（P6：关系/登记/核对/交流） ----------

/** relation_create / relation_set_status 的返回：pending 必须写明"待人确认" */
export function renderRelation(d: { src: number; dst: number; kind: string; status: 'pending' | 'active'; existed?: boolean }, budget = 400): string {
  const mark =
    d.status === 'active' ? 'active（已生效）' : 'pending（待人确认；人确认后才生效，D18）';
  const dup = d.existed ? ' · 已存在' : '';
  const text = `relation E-${d.src} -${d.kind}-> E-${d.dst} · ${mark}${dup}`;
  return clip(text, budget) + BUDGET_HINT(Math.min(text.length, budget), budget);
}

/** change_record 的返回：C-号 + 意图 + 元素 */
export function renderChangeRecord(d: { id: number; at: string; elements: number[] }, budget = 400): string {
  const els = d.elements.length ? d.elements.map((e) => `E-${e}`).join(' ') : '（无元素）';
  const text = `change C-${d.id} · ${ts(d.at)} · ${els}`;
  return clip(text, budget) + BUDGET_HINT(Math.min(text.length, budget), budget);
}

/** field_confirm 的返回：结论 + 状态（永远不是 aligned） */
export function renderFieldConfirm(
  d: { eid: number; key: string; verdict: string; state: 'ai_confirm' },
  budget = 400,
): string {
  const text = `confirm E-${d.eid}.${d.key} · ${d.verdict} · 字段状态=${d.state}（aligned 只能人拍，D11）`;
  return clip(text, budget) + BUDGET_HINT(Math.min(text.length, budget), budget);
}

/** inbox：待处理项（open thread / stale 字段 / pending 边） */
export function renderInbox(
  d: { threads: Array<{ id: number; eid: number; name: string; title: string | null; status: string; lastAt: string | null; lastBody: string | null }>; staleFields: number; pendingEdges: number; hiddenItems: number },
  budget = 700,
): string {
  const lines: string[] = [
    `inbox · ${d.threads.length} 个未关闭讨论 · stale ${d.staleFields} 字段 · pending ${d.pendingEdges} 边 · hidden ${d.hiddenItems}（默认不提）`,
  ];
  for (const t of d.threads.slice(0, 8)) {
    lines.push(`  T-${t.id} E-${t.eid} ${clip(t.name, 24)} · ${t.title ? clip(t.title, 24) : ''}${t.lastAt ? ` · ${ts(t.lastAt)}` : ''}`);
    if (t.lastBody) lines.push(`     ↳ ${clip(t.lastBody.replace(/\s+/g, ' '), 60)}`);
  }
  if (!d.threads.length) lines.push('  （没有未关闭讨论）');
  lines.push('next 讨论用 thread_post 回；核对用 field_confirm；pending 边用 relation_set_status');
  let text = '';
  for (const line of lines) {
    if (text.length + line.length + 1 > budget) {
      text += '\n…(inbox 截断)';
      break;
    }
    text += (text ? '\n' : '') + line;
  }
  return text + BUDGET_HINT(Math.min(text.length, budget), budget);
}

/** thread_post 的返回 */
export function renderThreadPost(d: { threadId: number; eid: number; messages: number }, budget = 400): string {
  const text = `thread T-${d.threadId} · E-${d.eid} · 已发（agent）· 共 ${d.messages} 条`;
  return clip(text, budget) + BUDGET_HINT(Math.min(text.length, budget), budget);
}

/** view_get：当前视角（人在看哪批）。visible 就是"屏幕上这些"的 E 号集合。 */
export function renderView(d: CurrentView, budget = 600): string {  if (!d.spec) {
    const text = 'view current · 还没有 UI 上报（打开 /2d 后自动上报；或 POST /api/view/current {visible:[...]}）';
    return clip(text, budget) + BUDGET_HINT(Math.min(text.length, budget), budget);
  }
  const s = d.spec;
  const lines: string[] = [`view current · 更新 ${ts(d.updatedAt)}`];
  if (s.project) lines.push(`  project ${s.project}`);
  if (s.selected) lines.push(`  selected E-${s.selected}`);
  if (s.expanded?.length) lines.push(`  expanded ${s.expanded.map((e) => `E-${e}`).join(' ')}`);
  if (s.visible?.length) {
    const shown = s.visible.slice(0, 40).map((e) => `E-${e}`).join(' ');
    lines.push(`  visible ${s.visible.length} 个：${shown}${s.visible.length > 40 ? ` …(+${s.visible.length - 40})` : ''}`);
  }
  lines.push('next 人问"屏幕上这些"→ 以 visible 为准；完整集合 GET /api/view/current');
  let text = '';
  for (const line of lines) {
    if (text.length + line.length + 1 > budget) {
      text += '\n…(view 截断)';
      break;
    }
    text += (text ? '\n' : '') + line;
  }
  return text + BUDGET_HINT(Math.min(text.length, budget), budget);
}

/** curation_set 的返回（E-2470）：hidden 明确"不再默认提"，恢复用 normal */
export function renderCuration(d: { eid: number; key: string; attention: string; changed: boolean }, budget = 400): string {
  const mark =
    d.attention === 'hidden'
      ? 'hidden（不再默认提；恢复用 normal）'
      : d.attention === 'normal'
        ? 'normal（已恢复默认）'
        : d.attention;
  const text = `curation E-${d.eid}.${d.key} = ${mark}${d.changed ? '' : ' · 未变'}`;
  return clip(text, budget) + BUDGET_HINT(Math.min(text.length, budget), budget);
}

/** P6 约束声明：告诉 AI 下一步做什么（核验，而不是只看"建卡成功"） */
export function renderConstraintDeclare(d: DeclareResult, symbolEid: number, symbolName: string): string {
  const head = d.created ? '已声明（新建）' : '已声明（已存在，幂等）';
  return [
    `${head} E-${d.eid} ref=${d.ref}`,
    `目标符号 E-${symbolEid} ${symbolName}`,
    `next 调 constraint_verify eid=E-${symbolEid}：抽取认出来才算过；missing 就补代码或改注释措辞后重抽`,
  ].join('\n');
}

/** L1 事故约束记录：给 AI 看清"记到哪、证据是什么、下次在哪提醒" */
export function renderBugfixRecord(r: BugfixResult): string {
  const head = r.created ? '已记录 L1 事故约束（新建）' : '已记录 L1 事故约束（已存在，幂等）';
  const lines = [
    `${head} E-${r.eid} ref=${r.ref}`,
    `落点 ${r.sites.map((s) => `${s.file ?? '?'}${s.line ? ':' + s.line : ''}#${s.name}`).join(' · ')}`,
    `next 改这些符号前：code_map / element_get 会先出 L1；重抽不会把它标 missing`,
  ];
  return lines.join('\n');
}

/** S2：从 L1 事故的修复 diff 推断候选；覆盖判定 + 整体修复验证 + 可选保存 */
export function renderInfer(
  r: InferReport,
  verify?: InferVerifyReport,
  saved?: { saved: number; eids: number[] },
  budget = 1600,
  minimal?: MinimizeReport,
): string {
  const lines: string[] = [
    `infer E-${r.bugfix.eid} ${r.bugfix.name} · commit=${r.bugfix.commit || '—'} · ${r.files.length} 文件 · 候选 ${r.candidates.length}（已覆盖 ${r.covered}）`,
  ];
  for (const [i, c] of r.candidates.entries()) {
    const cover = c.coveredBy != null ? `已覆盖 E-${c.coveredBy}` : `候选（${c.verification}）`;
    lines.push(`  [${i + 1}] ${c.kind} ${c.statement} @ ${c.site} [inferred·${cover}]`);
    if (c.evidence.length) lines.push(`      evidence: ${c.evidence.slice(0, 3).join('；')}`);
    if (c.coveredStatement) lines.push(`      现有：${clip(c.coveredStatement, 140)}`);
  }
  if (!r.candidates.length) lines.push('  （diff 里没有识别到可归类的修复信号；别硬猜，回看 commit 说明/测试）');
  for (const n of r.notes) lines.push(`note ${n}`);
  if (verify) {
    const label: Record<InferVerifyReport['verdict'], string> = {
      'repro-verified': 'repro-verified（当前通过 / 父提交失败）',
      'not-discriminative': 'not-discriminative（父提交也通过）',
      'current-failing': 'current-failing（当前都不通过）',
      'needs-browser': 'needs-browser（浏览器探针，未跑）',
      unknown: 'unknown（无法判定）',
    };
    lines.push(`verify·whole-fix ${label[verify.verdict]}：${verify.note}`);
  }
  if (saved) lines.push(`saved L2 推断候选 ${saved.saved} 条${saved.eids.length ? `：${saved.eids.map((e) => `E-${e}`).join(' ')}` : ''}`);
  if (minimal) {
    const label: Record<MinimizeReport['verdict'], string> = {
      'minimal-set': 'minimal-set',
      'no-command': 'no-command（浏览器探针/无命令，不能 toggle）',
      unknown: 'unknown',
      'no-candidates': 'no-candidates',
    };
    lines.push(
      `minimal·candidates ${label[minimal.verdict]}：必要 ${minimal.essential.map((i) => `[${i + 1}]`).join(' ') || '—'}；冗余 ${
        minimal.redundant.map((i) => `[${i + 1}]`).join(' ') || '—'
      }`,
    );
    lines.push(`  ${minimal.note}`);
  }
  lines.push('next 候选是推断，不是事实；采纳走 bugfix_record（L1）/ constraint_declare；别自动 gate');

  let text = '';
  for (const line of lines) {
    if (text.length + line.length + 1 > budget) {
      text += '\n…(infer 截断：调 budget 或 --max)';
      break;
    }
    text += (text ? '\n' : '') + line;
  }
  return text + BUDGET_HINT(Math.min(text.length, budget), budget);
}

/** P6 约束核验：声明 vs 抽取（ok / drift / missing）＋ 未声明清单 */
export function renderConstraintVerify(r: VerifyReport, budget: number): string {
  const lines: string[] = [
    `verify E-${r.symbol.eid} ${r.symbol.name}${r.symbol.file ? ' @ ' + r.symbol.file : ''} · 声明 ${r.matches.length} / 未声明 ${r.undeclared.length}`,
  ];
  if (!r.matches.length) lines.push('没有声明——先 constraint_declare（把你刚立的约束写下来），再核验。');
  for (const m of r.matches) {
    if (m.status === 'ok') {
      lines.push(`  ✅ ${m.kind} 抽取已认出（E-${m.matchedEid}，措辞相似 ${(m.score ?? 0).toFixed(2)}）`);
    } else if (m.status === 'drift') {
      lines.push(
        `  ⚠ ${m.kind} 抽取到同类但措辞对不上（E-${m.matchedEid}，相似 ${(m.score ?? 0).toFixed(2)}）\n` +
          `     声明：${m.statement.slice(0, 80)}\n     抽取：${(m.matchedStatement ?? '').slice(0, 80)}`,
      );
    } else {
      lines.push(`  ❌ ${m.kind} 抽取里没有同类约束：「${m.statement.slice(0, 80)}」→ 代码没写，还是抽取没认出？`);
    }
  }
  if (r.undeclared.length) {
    lines.push(`未声明（抽取到但你没声明）${r.undeclared.length}：`);
    for (const u of r.undeclared.slice(0, 5)) lines.push(`  - ${u.kind} E-${u.eid} ${u.statement.slice(0, 70)}`);
  }
  lines.push('next ok 就不用动；missing 补代码/注释后重抽；drift 统一措辞（抽的是原文）');

  let text = '';
  for (const line of lines) {
    if (text.length + line.length + 1 > budget) {
      text += '\n…(verify 截断：调 budget)';
      break;
    }
    text += (text ? '\n' : '') + line;
  }
  return text + BUDGET_HINT(Math.min(text.length, budget), budget);
}
