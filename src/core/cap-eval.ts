/**
 * C6 评价结果（机读）：把 docs 里的评分表读成结构化数据，并做「可复算」核验。
 *
 * 立论（专项档 §2 · 评分标准 §6）：
 *   - **md 是唯一事实源**，本模块只读不写。月度流程＝人改「实际值」一列、分数按公式重算；
 *     再造一份 JSON 副本＝双写，必然漂移（这也是评分纪律自己立的规矩）。
 *   - C6 **不评价能力**，只证明「这个分怎么来」。所以机检只做两件确定性的事：
 *       ① 完整性：C1–C5 每一行是否都有 **公式 / 实际 / 得分 / 证据** 四个非空单元格 → 证明数 x/5；
 *       ② 可复算：Σ项得分＝合计行 · 合计→折算＝round(总分/100×3,1) · 四处表（标准 §0 / 专项 §3 /
 *         评价记录 / 专项 §7 末表）互相对账。
 *   - 公式复算**尽力而为**：只有形如「N ×…」的比例式才回算（容差 0.1，因为分数只保留 1 位）；
 *     阈值式（「≤20% 满；≤30% 半」）与「有则满、无则 0」一律标 manual——**不猜、不判红**。
 *   - **不做自动机评**：任何不符只报「待核」，不自动改分；改不改表由人决定。
 *
 * 撤除面（D32 增量不破坏）：删本文件 ＋ `src/http/server.ts` 的 `/eval`、`/api/eval` 两条路由
 *   ＋ `src/cli.ts` 的 `case 'eval'` ＋ `web2d/eval.html` ＋ `web2d/main.html` 一行入口
 *   ＋ `test/eval-smoke.mjs`；其余能力（图/MCP/约束）与本块零耦合。
 */

import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';

export type DirKey = 'C1' | 'C2' | 'C3' | 'C4' | 'C5';
export const DIR_KEYS: DirKey[] = ['C1', 'C2', 'C3', 'C4', 'C5'];
const SCALE_PER = 3;
const SCALE_TOTAL = 15;

export interface EvalRecheck {
  /** proportional＝比例式可回算；tiered＝阈值档位式（满/半/0）；manual＝公式或实际读不出数 */
  kind: 'proportional' | 'tiered' | 'manual';
  rate: number | null;
  expect: number | null;
  delta: number | null;
  /** true 对上了 · false 对不上（待核） · null 不可自动回算 */
  ok: boolean | null;
  why: string;
}

export interface EvalItem {
  name: string;
  weight: number | null;
  formula: string;
  actual: string;
  scoreText: string;
  score: number | null;
  evidence: string;
  missing: string[];
  recheck: EvalRecheck;
}

export interface EvalDirection {
  key: DirKey;
  title: string;
  declaredRaw: number | null;
  declaredScaled: number | null;
  items: EvalItem[];
  sumItems: number | null;
  totalRowRaw: number | null;
  totalRowScaled: number | null;
  scaledFromSum: number | null;
  tableScore: number | null;
  gapText: string;
  readout: string;
  proof: boolean;
  proofReasons: string[];
  issues: string[];
  board: string;
  next: string;
  nextFromDoc: string;
}

export interface HistoryRow {
  date: string;
  scores: Record<DirKey, number | null>;
  total: string;
  c6: string;
  decision: string;
}

export interface Drift {
  where: string;
  detail: string;
}

/** 一份「| # | 方向 | 得分/3 | 主要缺口 |」总表的解析结果 */
interface EvalSummary {
  score: Record<string, number | null>;
  total: string | null;
  c6: string | null;
  gap: Record<string, string>;
}

const EMPTY_SUMMARY: EvalSummary = { score: {}, total: null, c6: null, gap: {} };
const EMPTY_ROADMAP: CapEvalData['roadmap'] = [];
const EMPTY_STEPS: Array<{ key: string; current: number | null; board: string; next: string }> = [];

export interface CapEvalData {
  generatedAt: string;
  files: { standard: string; record: string; special: string };
  mtime: { standard: string | null; record: string | null; special: string | null };
  missingFiles: string[];
  scale: { per: number; total: number };
  directions: EvalDirection[];
  declared: { score: Record<string, number | null>; total: string | null; c6: string | null };
  declaredSpecial: { score: Record<string, number | null>; total: string | null; c6: string | null };
  computed: {
    scaled: Record<string, number | null>;
    rawTotal: number | null;
    total: number | null;
    proof: number;
    proofDirs: DirKey[];
    unproved: Array<{ key: DirKey; reasons: string[] }>;
    /** C6 第二层：机器能自动回算的行数 / 总行数（比例式公式＋实际值含比例才可回算） */
    recomputable: { ok: number; total: number; rate: number | null };
  };
  drifts: Drift[];
  manual: Array<{ key: DirKey; item: string; why: string }>;
  history: HistoryRow[];
  roadmap: Array<{ stage: string; focus: string; maps: string; exit: string }>;
  orderNote: string;
  verdict: string;
}

/* ------------------------------------------------------------------ md 工具 */

/** 一行是不是表格行（首尾都有 `|`）。 */
const isPipeRow = (line: string): boolean => {
  const t = line.trim();
  return t.startsWith('|') && t.endsWith('|');
};
/** 单元格数组是不是分隔行（`---` / `---:`）。 */
const isSeparator = (cells: string[]): boolean => cells.length > 0 && cells.every((c) => /^:?-{2,}:?$/.test(c));

/** 段落里第一张「表头命中」的表格数据行（表头与分隔行都不返回；表格被非表格行结束）。 */
function tableRows(lines: string[], headerHit: (c: string[]) => boolean): string[][] {
  const rows: string[][] = [];
  let inTable = false;
  for (const line of lines) {
    if (!isPipeRow(line)) {
      if (inTable) break;
      continue;
    }
    const cells = line.trim().slice(1, -1).split('|').map((s) => s.trim());
    if (isSeparator(cells)) continue;
    if (!inTable) {
      if (headerHit(cells)) inTable = true;
      continue;
    }
    rows.push(cells);
  }
  return rows;
}

const bare = (s: string | null | undefined): string => (s ?? '').replace(/\*\*/g, '').replace(/`/g, '').trim();
const one = (v: number): number => Math.round(v * 10) / 10;

function num(s: string | null | undefined): number | null {
  const m = /-?\d+(?:\.\d+)?/.exec(bare(s));
  return m ? Number(m[0]) : null;
}

/** 折算口径：方向分 = round(总分/100×3, 1 位小数)；先乘 3 再除 100，避免浮点少进一位（35→1.05→1.1）。 */
function scaleOf(raw: number | null): number | null {
  if (raw == null) return null;
  return one((raw * 3) / 100);
}

function sections(md: string): Array<{ head: string; lines: string[] }> {
  const out: Array<{ head: string; lines: string[] }> = [];
  let cur: { head: string; lines: string[] } | null = null;
  for (const line of md.split(/\r?\n/)) {
    if (/^##\s/.test(line)) {
      if (cur) out.push(cur);
      cur = { head: line.replace(/^##\s*/, '').trim(), lines: [] };
    } else if (cur) {
      cur.lines.push(line);
    }
  }
  if (cur) out.push(cur);
  return out;
}

function readFile(root: string, rel: string): { text: string; mtime: string | null } | null {
  const p = path.join(root, rel);
  try {
    return { text: readFileSync(p, 'utf8'), mtime: statSync(p).mtime.toISOString() };
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------ 各类表解析 */

/** §0 总表 / 专项 §3 总表：`| # | 方向 | 得分/3 | 主要缺口 |` */
function summaryTable(lines: string[]): EvalSummary {
  const score: Record<string, number | null> = {};
  const gap: Record<string, string> = {};
  let total: string | null = null;
  let c6: string | null = null;
  for (const c of tableRows(lines, (h) => bare(h[1]) === '方向')) {
    const key = bare(c[0] ?? '');
    const val = bare(c[2] ?? '');
    if (/^C[1-5]$/.test(key)) {
      score[key] = num(val);
      gap[key] = bare(c[3] ?? '');
    } else if (key.includes('C1') && key.includes('C5')) {
      total = /\d+(\.\d+)?/.test(val) ? val : null;
    } else if (key === 'C6') {
      c6 = /\d+\s*\/\s*\d+/.test(val) ? val : null;
    }
  }
  return { score, total, c6, gap };
}

/** 评分项表格：`| 项 | 权重 | 公式 / 标准 | 实际 | 得分 | 证据 |`（合计行单独摘出）。 */
function itemTable(lines: string[]): { items: string[][]; total: string[] | null } {
  const items: string[][] = [];
  let total: string[] | null = null;
  for (const c of tableRows(lines, (h) => bare(h[0]) === '项' && bare(h[1]).startsWith('权重'))) {
    if (bare(c[0]) === '合计') total = c;
    else items.push(c);
  }
  return { items, total };
}

function recheck(formula: string, actual: string, weight: number | null, score: number | null): EvalRecheck {
  const f = bare(formula);
  const proportional = /^\d+(?:\.\d+)?\s*×/.test(f);
  if (!proportional) {
    const tiered = /满|没有\s*0/.test(f);
    return {
      kind: tiered ? 'tiered' : 'manual',
      rate: null,
      expect: null,
      delta: null,
      ok: null,
      why: tiered ? '阈值档位式（满/半/0），不按比例回算' : '公式不是「N × 比例」式，需人工复算',
    };
  }
  const pct = /(\d+(?:\.\d+)?)\s*%/.exec(actual);
  const frac = /(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)/.exec(actual);
  let rate: number | null = null;
  if (pct) rate = Number(pct[1]) / 100;
  else if (frac && Number(frac[2]) !== 0) rate = Number(frac[1]) / Number(frac[2]);
  if (rate == null || weight == null || score == null) {
    return { kind: 'proportional', rate, expect: null, delta: null, ok: null, why: '实际值里读不出比例（未测/文字），需人工复算' };
  }
  const expect = one(rate * weight);
  const delta = one(Math.abs(expect - score));
  return {
    kind: 'proportional',
    rate: one(rate * 100) / 100,
    expect,
    delta,
    ok: delta <= 0.1,
    why: delta <= 0.1 ? `${weight} × ${(rate * 100).toFixed(1)}% = ${expect}` : `按公式应为 ${expect}，表内写 ${score}`,
  };
}

function parseStandard(md: string) {
  const secs = sections(md);
  const summary = summaryTable(secs.find((s) => /^0[.\s]/.test(s.head))?.lines ?? []);
  // §7 当前结论与下一步：`| 方向 | 当前 | 最短的板 | 下一步（最小动作） |`＝给"下一步往哪迭代"看的表
  const nextSec = secs.find((s) => /^7[.\s]/.test(s.head));
  const nextSteps = tableRows(nextSec?.lines ?? [], (h) => bare(h[0]) === '方向' && bare(h[1]) === '当前').map((c) => ({
    key: bare(c[0] ?? ''),
    current: num(c[1] ?? ''),
    board: bare(c[2] ?? ''),
    next: bare(c[3] ?? ''),
  }));
  const orderM = /\*\*顺序\*\*：(.+)/.exec(md);
  const dirs: EvalDirection[] = [];
  for (const sec of secs) {
    const m = /^(\d+)\.\s*(C([1-5]))\s+(.+?)｜\s*(\d+(?:\.\d+)?)\/100\s*→\s*\*{0,2}(\d+(?:\.\d+)?)\*{0,2}\s*$/.exec(sec.head);
    if (!m) continue;
    const key = m[2] as DirKey;
    const { items, total } = itemTable(sec.lines);
    const parsed: EvalItem[] = items.map((c) => {
      const name = bare(c[0] ?? '');
      const weight = num(c[1] ?? '');
      const formula = bare(c[2] ?? '');
      const actual = bare(c[3] ?? '');
      const scoreText = bare(c[4] ?? '');
      const score = num(c[4] ?? '');
      const evidence = bare(c[5] ?? '');
      const missing: string[] = [];
      if (!formula) missing.push('公式');
      if (!actual) missing.push('实际');
      if (!scoreText || score == null) missing.push('得分');
      if (!evidence) missing.push('证据');
      if (weight == null) missing.push('权重');
      return { name, weight, formula, actual, scoreText, score, evidence, missing, recheck: recheck(formula, actual, weight, score) };
    });
    const sumItems = parsed.length ? one(parsed.reduce((s, x) => s + (x.score ?? 0), 0)) : null;
    const totalRowRaw = total ? num(total[4] ?? '') : null;
    const totalRowScaled = total ? scaleOf(totalRowRaw) : null;
    const scaledFromSum = scaleOf(sumItems);
    const readoutM = /\*\*解读\*\*：(.+)/.exec(sec.lines.join('\n'));
    dirs.push({
      key,
      title: (m[4] ?? '').trim(),
      declaredRaw: Number(m[5]),
      declaredScaled: Number(m[6]),
      items: parsed,
      sumItems,
      totalRowRaw,
      totalRowScaled,
      scaledFromSum,
      tableScore: summary.score[key] ?? null,
      gapText: summary.gap[key] ?? '',
      readout: readoutM ? bare(readoutM[1]) : '',
      proof: true,
      proofReasons: [],
      issues: [],
      board: '',
      next: '',
      nextFromDoc: '',
    });
  }
  return { summary, dirs, nextSteps, orderNote: orderM ? bare(orderM[1]) : '' };
}

function parseRecord(md: string): HistoryRow[] {
  const out: HistoryRow[] = [];
  // 记录档只有一张表、没有 `##` 分节；这里直接扫全文（表格首列＝日期）
  for (const c of tableRows(md.split(/\r?\n/), (h) => bare(h[0]) === '日期')) {
    const date = /\d{4}-\d{2}-\d{2}/.exec(bare(c[0] ?? ''))?.[0];
    if (!date) continue;
    const scores = {} as Record<DirKey, number | null>;
    DIR_KEYS.forEach((k, i) => {
      scores[k] = num(c[1 + i] ?? '');
    });
    out.push({ date, scores, total: bare(c[6] ?? ''), c6: bare(c[7] ?? ''), decision: bare(c[8] ?? '') });
  }
  return out;
}

function parseSpecial(md: string) {
  const secs = sections(md);
  const summary = summaryTable(secs.find((s) => /^3[.\s]/.test(s.head))?.lines ?? []);
  const roadmapSec = secs.find((s) => /^6[.\s]/.test(s.head));
  const roadmap = tableRows(roadmapSec?.lines ?? [], (h) => bare(h[0]) === '阶段').map((c) => ({
    stage: bare(c[0] ?? ''),
    focus: bare(c[1] ?? ''),
    maps: bare(c[2] ?? ''),
    exit: bare(c[3] ?? ''),
  }));
  const nextSec = secs.find((s) => /^7[.\s]/.test(s.head));
  const nextSteps = tableRows(nextSec?.lines ?? [], (h) => bare(h[0]) === '方向' && bare(h[1]) === '当前').map((c) => ({
    key: bare(c[0] ?? ''),
    current: num(c[1] ?? ''),
    board: bare(c[2] ?? ''),
    next: bare(c[3] ?? ''),
  }));
  // §4 逐项一句话：`### C1 …｜1.8` 段里的「为什么是 X」「下一步」
  const perDir = new Map<string, { why: string; next: string }>();
  let cur: string | null = null;
  for (const line of (secs.find((s) => /^4[.\s]/.test(s.head))?.lines ?? []).concat([])) {
    const h = /^###\s*(C[1-5])\b/.exec(line.trim());
    if (h) {
      cur = h[1] ?? null;
      continue;
    }
    if (!cur) continue;
    const why = /-\s*\*\*为什么是.*?\*\*：(.+)/.exec(line);
    const next = /-\s*\*\*下一步\*\*：(.+)/.exec(line);
    const box = perDir.get(cur) ?? { why: '', next: '' };
    if (why) box.why = bare(why[1]);
    if (next) box.next = bare(next[1]);
    perDir.set(cur, box);
  }
  // §7 末表＝评价记录的副本（同一张表写了两处，对账用）
  const tailRecord = parseRecord(md);
  const orderM = /\*\*顺序\*\*：(.+)/.exec(md);
  return { summary, roadmap, nextSteps, perDir, tailRecord, orderNote: orderM ? bare(orderM[1]) : '' };
}

/* -------------------------------------------------------------- 主入口 */

export function capEvalData(root: string): CapEvalData {
  const files = {
    standard: 'docs/评分标准-C1-C5.md',
    record: 'docs/评价记录.md',
    special: 'docs/专项-AI支撑-代码逻辑支撑.md',
  };
  const missingFiles: string[] = [];
  const mtime = { standard: null as string | null, record: null as string | null, special: null as string | null };
  const std = readFile(root, files.standard);
  const rec = readFile(root, files.record);
  const spa = readFile(root, files.special);
  if (!std) missingFiles.push(files.standard);
  if (!rec) missingFiles.push(files.record);
  if (!spa) missingFiles.push(files.special);
  mtime.standard = std?.mtime ?? null;
  mtime.record = rec?.mtime ?? null;
  mtime.special = spa?.mtime ?? null;

  const parsed = std
    ? parseStandard(std.text)
    : { summary: EMPTY_SUMMARY, dirs: [] as EvalDirection[], nextSteps: EMPTY_STEPS, orderNote: '' };
  const sp = spa
    ? parseSpecial(spa.text)
    : {
        summary: EMPTY_SUMMARY,
        roadmap: EMPTY_ROADMAP,
        nextSteps: EMPTY_STEPS,
        perDir: new Map<string, { why: string; next: string }>(),
        tailRecord: [] as HistoryRow[],
        orderNote: '',
      };
  const history = rec ? parseRecord(rec.text) : [];

  const drifts: Drift[] = [];
  const manual: Array<{ key: DirKey; item: string; why: string }> = [];

  for (const d of parsed.dirs) {
    const box = sp.perDir.get(d.key);
    d.nextFromDoc = box?.next ?? '';
    // 下一步两处来源：评分标准 §7（最短的板＋最小动作）优先，专项档 §4 的一句话兜底
    const step = parsed.nextSteps.find((x) => x.key === d.key) ?? sp.nextSteps.find((x) => x.key === d.key);
    d.board = step?.board ?? '';
    d.next = step?.next ?? box?.next ?? '';

    // ① 完整性＝C6 的证明口径
    if (!d.items.length) {
      d.proof = false;
      d.proofReasons.push('没有推导行');
    }
    for (const it of d.items) {
      if (it.missing.length) {
        d.proof = false;
        d.proofReasons.push(`「${it.name}」缺 ${it.missing.join('/')}`);
      }
      if (it.recheck.ok === false) drifts.push({ where: `${d.key}·${it.name}`, detail: it.recheck.why });
      else if (it.recheck.ok === null) manual.push({ key: d.key, item: it.name, why: it.recheck.why });
    }

    // ② 可复算：行内三级对账（合计行 ↔ Σ项 ↔ 标题 ↔ §0 总表）
    if (d.sumItems != null && d.totalRowRaw != null && Math.abs(d.sumItems - d.totalRowRaw) > 0.051) {
      d.issues.push(`Σ项得分 ${d.sumItems} ≠ 合计行 ${d.totalRowRaw}`);
      drifts.push({ where: `${d.key}·合计`, detail: `Σ项得分 ${d.sumItems}，表内合计写 ${d.totalRowRaw}` });
    }
    if (d.totalRowRaw != null && d.declaredRaw != null && Math.abs(d.totalRowRaw - d.declaredRaw) > 0.051) {
      drifts.push({ where: `${d.key}·小标题`, detail: `小标题 ${d.declaredRaw}/100，合计行 ${d.totalRowRaw}/100` });
    }
    if (d.scaledFromSum != null && d.totalRowScaled != null && Math.abs(d.scaledFromSum - d.totalRowScaled) > 0.051) {
      drifts.push({ where: `${d.key}·折算`, detail: `${d.totalRowRaw}/100 折算应为 ${d.scaledFromSum}，表内写 ${d.totalRowScaled}` });
    }
    if (d.scaledFromSum != null && d.tableScore != null && Math.abs(d.scaledFromSum - d.tableScore) > 0.051) {
      drifts.push({ where: `${d.key}·总表`, detail: `明细算出 ${d.scaledFromSum}，§0 总表写 ${d.tableScore}` });
    }
    if (d.scaledFromSum != null && d.declaredScaled != null && Math.abs(d.scaledFromSum - d.declaredScaled) > 0.051) {
      drifts.push({ where: `${d.key}·小标题`, detail: `明细算出 ${d.scaledFromSum}，小标题写 ${d.declaredScaled}` });
    }
  }

  const scaled = {} as Record<string, number | null>;
  const proofDirs: DirKey[] = [];
  for (const d of parsed.dirs) {
    scaled[d.key] = d.scaledFromSum;
    if (d.proof) proofDirs.push(d.key);
  }
  const rawTotal = parsed.dirs.length ? one(parsed.dirs.reduce((s, d) => s + (d.sumItems ?? 0), 0)) : null;
  const total = parsed.dirs.length ? one(parsed.dirs.reduce((s, d) => s + (d.scaledFromSum ?? 0), 0)) : null;

  // ③ 四处表互相对账（人每月只改一列，最容易漏的就是没同步）
  for (const d of parsed.dirs) {
    const v = sp.summary.score[d.key];
    if (v != null && d.tableScore != null && Math.abs(v - d.tableScore) > 0.051) {
      drifts.push({ where: `${d.key}·两份总表`, detail: `评分标准 §0 写 ${d.tableScore}，专项档 §3 写 ${v}` });
    }
  }
  const latest = history[history.length - 1];
  if (latest) {
    for (const d of parsed.dirs) {
      const v = latest.scores[d.key];
      if (v != null && d.scaledFromSum != null && Math.abs(v - d.scaledFromSum) > 0.051) {
        drifts.push({ where: `${d.key}·评价记录`, detail: `${latest.date} 记 ${v}，明细算出 ${d.scaledFromSum}` });
      }
    }
    const n = /\d+(?:\.\d+)?/.exec(latest.total)?.[0];
    if (n != null && total != null && Math.abs(Number(n) - total) > 0.051) {
      drifts.push({ where: '合计·评价记录', detail: `${latest.date} 记 ${latest.total}，明细算出 ${total}/${SCALE_TOTAL}` });
    }
    const c6n = /(\d+)\s*\/\s*(\d+)/.exec(latest.c6);
    if (c6n && Number(c6n[1]) !== proofDirs.length) {
      drifts.push({ where: 'C6·评价记录', detail: `${latest.date} 记 ${latest.c6}，机检算出 ${proofDirs.length}/${parsed.dirs.length}` });
    }
  }
  const tail = sp.tailRecord[sp.tailRecord.length - 1];
  if (tail && latest && tail.date === latest.date) {
    for (const d of parsed.dirs) {
      if (tail.scores[d.key] != null && latest.scores[d.key] != null && Math.abs((tail.scores[d.key] ?? 0) - (latest.scores[d.key] ?? 0)) > 0.051) {
        drifts.push({ where: `${d.key}·专项档末表`, detail: `专项档 §7 记 ${tail.scores[d.key]}，评价记录记 ${latest.scores[d.key]}` });
      }
    }
  }

  const declaredC6 = parsed.summary.c6 ?? sp.summary.c6;
  if (declaredC6) {
    const dn = /(\d+)\s*\/\s*(\d+)/.exec(declaredC6);
    if (dn && Number(dn[1]) !== proofDirs.length) {
      drifts.push({ where: 'C6·总表', detail: `总表写 ${declaredC6}，机检算出 ${proofDirs.length}/${parsed.dirs.length}` });
    }
  }

  const unproved = parsed.dirs.filter((d) => !d.proof).map((d) => ({ key: d.key, reasons: d.proofReasons }));
  const rowCount = parsed.dirs.reduce((s, x) => s + x.items.length, 0);
  const recomputeOk = parsed.dirs.reduce((s, x) => s + x.items.filter((i) => i.recheck.ok === true).length, 0);
  const recomputable = { ok: recomputeOk, total: rowCount, rate: rowCount ? Math.round((recomputeOk / rowCount) * 1000) / 10 : null };
  const parts: string[] = [];
  if (!missingFiles.length) {
    parts.push(`C6 机检：${proofDirs.length}/${parsed.dirs.length} 方向有完整推导行`);
    parts.push(`分数 ${total ?? '—'}/${SCALE_TOTAL}`);
    parts.push(`可复算率 ${recomputable.ok}/${recomputable.total}${recomputable.rate != null ? `（${recomputable.rate}%）` : ''}`);
    parts.push(drifts.length ? `${drifts.length} 处待核（不自动改分）` : '表内算式全对得上');
    if (manual.length) parts.push(`${manual.length} 项需人工复算`);
  } else {
    parts.push(`缺文件：${missingFiles.join('、')}`);
  }

  return {
    generatedAt: new Date().toISOString(),
    files,
    mtime,
    missingFiles,
    scale: { per: SCALE_PER, total: SCALE_TOTAL },
    directions: parsed.dirs,
    declared: { score: parsed.summary.score, total: parsed.summary.total, c6: parsed.summary.c6 },
    declaredSpecial: { score: sp.summary.score, total: sp.summary.total, c6: sp.summary.c6 },
    computed: { scaled, rawTotal, total, proof: proofDirs.length, proofDirs, unproved, recomputable },
    drifts,
    manual,
    history,
    roadmap: sp.roadmap,
    orderNote: parsed.orderNote || sp.orderNote,
    verdict: parts.join(' · '),
  };
}

/* ---------------------------------------------------------- CLI 文本渲染 */

export function renderCapEval(d: CapEvalData, budget: number = 2000): string {
  const L: string[] = [];
  L.push(`C6 评价 · ${d.verdict}`);
  L.push(`来源（唯一事实源＝md）：${d.files.standard} / ${d.files.record}`);
  if (d.missingFiles.length) L.push(`✗ 缺文件：${d.missingFiles.join('、')}`);
  for (const x of d.directions) {
    const flag = x.proof ? '证明✓' : '证明✗';
    L.push(`${x.key} ${x.title} · ${x.scaledFromSum ?? '—'}/${d.scale.per}（${x.sumItems ?? '—'}/100）· ${flag}${x.gapText ? ` · 缺口 ${x.gapText}` : ''}`);
    if (!x.proof) L.push(`   ↳ ${x.proofReasons.join('；')}`);
  }
  if (d.drifts.length) {
    L.push('待核（机检发现表与算式不一致，不自动改分）：');
    for (const r of d.drifts.slice(0, 12)) L.push(`  · ${r.where}：${r.detail}`);
    if (d.drifts.length > 12) L.push(`  …另 ${d.drifts.length - 12} 处`);
  }
  if (d.manual.length) {
    const names = d.manual.slice(0, 6).map((m) => `${m.key}·${m.item}`).join('、');
    L.push(`需人工复算 ${d.manual.length} 项（档位式/文字式，机器不猜不判红）：${names}${d.manual.length > 6 ? ` …另 ${d.manual.length - 6} 项见 /eval 页面` : ''}`);
  }
  if (d.history.length) {
    L.push('趋势：' + d.history.slice(-6).map((h) => `${h.date} ${h.total}·C6 ${h.c6}`).join(' → '));
  }
  const steps = d.directions.map((x) => ({ key: x.key, next: x.next || x.nextFromDoc })).filter((x) => x.next);
  if (steps.length) {
    L.push('下一步：');
    for (const s of steps) L.push(`  ${s.key} ${s.next}`);
  }
  if (d.orderNote) L.push(`顺序：${d.orderNote}`);
  const text = L.join('\n');
  return text.length > budget ? text.slice(0, budget) + `\n…(截断 ${text.length - budget} 字，看 /eval 页面)` : text;
}
