/**
 * 约束点扫描（P0）：从代码行与符号注释里找"不能破的东西"。
 *
 * 立论（2026-10-24 用户需求）：改一点之所以炸，常常不是没看懂被改的那行，
 * 而是没看见**别处那条规则**——先排序再截断、写字段要带版本、互斥组要一起改。
 * 这些规则不在调用链上（所以在 chains 的路径里也看不见），必须单独抽。
 *
 * 只做**单符号内**的形态识别：不猜跨文件契约、不做数据流（P2 再说）。
 * 两条纪律：
 *   1. 形态规则判不了语义 ⇒ 拿不准的标 `inferred`，宁可少给不可错给；
 *   2. 只描述"这里有个约束"，不替人决定该不该改（INFERRED 与 EXTRACTED 分开）。
 */

export const CONSTRAINT_KINDS = ['ORDER', 'BOUND', 'GUARD', 'VERSION', 'IDEMPOTENT', 'POLICY'] as const;
export type ConstraintKind = (typeof CONSTRAINT_KINDS)[number];

/**
 * L1（真实 bug 修复）专用类别：自动扫描**不**产出这四类，避免把推断噪声塞进事故约束。
 * FRAME＝什么不能变；PRIORITY＝重叠时谁赢；GESTURE＝手势/事件顺序；STATE＝状态机/模式互斥。
 */
export const BUGFIX_KINDS = ['FRAME', 'PRIORITY', 'GESTURE', 'STATE'] as const;
export type BugfixKind = (typeof BUGFIX_KINDS)[number];
export const ALL_CONSTRAINT_KINDS = [...CONSTRAINT_KINDS, ...BUGFIX_KINDS] as const;
export type AnyConstraintKind = (typeof ALL_CONSTRAINT_KINDS)[number];

export interface ConstraintHit {
  kind: ConstraintKind;
  /** 1-based 绝对行号（与 code_locations 同口径） */
  line: number;
  /** 一句话说明这条约束在保什么 */
  statement: string;
  /** exact＝形态即结论；inferred＝只是"看起来是约束"，需人确认 */
  confidence: 'exact' | 'inferred';
  /** code＝代码形态；comment＝注释原文（最值钱的一类：写了"为什么"） */
  basis: 'code' | 'comment';
  /** 注释类强度（只有/必须 > 顺序 > 否则/不能），用于同符号内挑前几条 */
  strength?: number;
  /** 落点原文指纹（归一化后的整行 / 注释正文）：P2 用来区分"实现被改"与"形态消失" */
  probe?: string;
  /** P3-3 契约方向：caller＝调用方义务；callee＝本函数对外保证 */
  contract?: 'caller' | 'callee';
}

export interface ScanInput {
  /** 符号起始行（1-based） */
  line: number;
  /** 符号结束行（含） */
  endLine: number;
  /** 符号级注释原文（档 2，抽不到就是空串） */
  doc: string;
  /** 文件全文（按行切好，省得重复 split） */
  lines: string[];
}

/** 单符号上限：宁可截断，不可把一张卡撑成清单 */
export const MAX_PER_SYMBOL = 5;
/** 单符号注释类上限：注释里的"必须/不得"常常是同一段的重复表述 */
const MAX_COMMENT = 6;

const CLIP = 96;

const VERSION_RX = /expectedVersion|version_conflict|BEGIN IMMEDIATE|journal_mode|writer[_-]?lock/i;
const IDEMPOTENT_RX = /INSERT\s+OR\s+(IGNORE|REPLACE)/i;
const ORDER_RX = /\.sort\s*\(|localeCompare/;
const BOUND_EXACT_RX = /Math\.(min|max)\s*\(|\bMAX_[A-Z0-9_]{2,}\b|\bmax(?:Files|Chars|Depth|Flows|Members|Nodes|Rows)\b/;
const BOUND_SLICE_RX = /\.slice\(\s*0\s*,/;
const GUARD_RX = /throw new |if \(!.*\)\s*(return|throw)/;
/** 纯展示截断（截字符给日志/HTML 看）不是约束 */
const DISPLAY_RX = /textContent|innerHTML|JSON\.stringify|esc\(|toFixed|toLocaleString|console\.|stderr|stdout/i;
/**
 * 声明行不是约束（2026-10-24 首跑实测）：`expectedVersion?: number;`、`maxFiles?: number;`、
 * 函数签名里的 `maxFiles: number` 都被 BOUND/VERSION 误命中——它们只声明了形状，没说"改它要守什么"。
 */
const DECL_RX =
  /^\s*(?:export\s+)?(?:interface|type|function|class|import|declare)\b|^\s*[A-Za-z_$][\w$]*\??\s*:\s*[^=;]+;?\s*$/;

const COMMENT_RX = /必须|不得|只能|顺序|否则|一旦|宁可|不可|不能|务必|禁止|只有|误杀|切勿|不要|\bmust\b|\bnever\b|\bonly\b/i;
/** P3-3：调用方义务（"调用方必须先…/调用前必须…/入参必须…"） */
const CALLER_CONTRACT_RX = /调用方(必须|需|要|负责)|调用前(必须|需|要)|入参(必须|需|要)|传参(必须|需)|\bcaller(s)? must\b|\bbefore calling\b/i;
/** P3-3：本函数对外保证（"返回值保证有序/一定非空…"） */
const CALLEE_CONTRACT_RX = /返回值?(保证|一定|总是|始终)|保证(返回|有序|非空|唯一)|必返回|\balways returns\b|\bguarantee(d)?\b/i;
const COMMENT_ORDER_RX = /顺序|排序|先.+再|之前|之后/;
const COMMENT_BOUND_RX = /上限|最多|不超过|截断|限深|限量|条数|max/i;
const COMMENT_EXCLUSIVE_RX = /互斥|只能有一个|不能同时|一起改|同步/;

function clip(s: string): string {
  const t = s.trim().replace(/\s+/g, ' ');
  return t.length > CLIP ? `${t.slice(0, CLIP)}…` : t;
}

function label(kind: ConstraintKind): string {
  switch (kind) {
    case 'ORDER':
      return '排序/顺序';
    case 'BOUND':
      return '上限/截断';
    case 'GUARD':
      return '前置校验';
    case 'VERSION':
      return '并发/版本';
    case 'IDEMPOTENT':
      return '幂等写入';
    default:
      return '文字规定';
  }
}

/** 给 bugfix_record / 渲染用：所有 kind 的人话标签（自动扫描仍只用 ConstraintKind） */
export function constraintLabel(kind: string): string {
  switch (kind) {
    case 'ORDER':
      return '排序/顺序';
    case 'BOUND':
      return '上限/截断';
    case 'GUARD':
      return '前置校验';
    case 'VERSION':
      return '并发/版本';
    case 'IDEMPOTENT':
      return '幂等写入';
    case 'POLICY':
      return '文字规定';
    case 'FRAME':
      return '不可变条件';
    case 'PRIORITY':
      return '命中优先级';
    case 'GESTURE':
      return '手势/事件顺序';
    case 'STATE':
      return '状态机/模式';
    default:
      return kind || '约束';
  }
}

/** 代码行 → 至多一条命中（同一行不重复报） */
function scanLine(ln: string, lineNo: number): ConstraintHit | null {
  if (!ln || ln.trim().length < 4) return null;
  const text = ln.trim();
  if (DECL_RX.test(text)) return null;
  // 正则字面量声明不是约束（首跑实测：约束检测器把自己的 VERSION_RX 命中成约束了）
  if (/^\s*(?:const|let|var)\s+\w+\s*=\s*\//.test(text)) return null;
  if (VERSION_RX.test(ln)) {
    return { kind: 'VERSION', line: lineNo, statement: `${label('VERSION')}：${clip(text)}`, confidence: 'exact', basis: 'code' };
  }
  if (IDEMPOTENT_RX.test(ln)) {
    return { kind: 'IDEMPOTENT', line: lineNo, statement: `${label('IDEMPOTENT')}：${clip(text)}`, confidence: 'exact', basis: 'code' };
  }
  if (ORDER_RX.test(ln) && /\.sort\s*\(/.test(ln)) {
    return { kind: 'ORDER', line: lineNo, statement: `${label('ORDER')}：${clip(text)}`, confidence: 'exact', basis: 'code' };
  }
  if (BOUND_EXACT_RX.test(ln)) {
    return { kind: 'BOUND', line: lineNo, statement: `${label('BOUND')}：${clip(text)}`, confidence: 'exact', basis: 'code' };
  }
  if (BOUND_SLICE_RX.test(ln) && !DISPLAY_RX.test(ln)) {
    return { kind: 'BOUND', line: lineNo, statement: `${label('BOUND')}：${clip(text)}`, confidence: 'inferred', basis: 'code' };
  }
  if (GUARD_RX.test(ln) && !DISPLAY_RX.test(ln)) {
    return { kind: 'GUARD', line: lineNo, statement: `${label('GUARD')}：${clip(text)}`, confidence: 'inferred', basis: 'code' };
  }
  return null;
}

/** 注释行 → 至多一条命中；kind 由措辞粗分（顺序/上限/互斥/其他） */
function scanComment(lineText: string, lineNo: number): ConstraintHit | null {
  if (!COMMENT_RX.test(lineText)) return null;
  const body = lineText.replace(/^\s*(\/\/+|\*+|\/\*+|#+)\s?/, '').replace(/\*\/\s*$/, '').trim();
  if (body.length < 6) return null;
  // 外壳协议行（v3 `@ctl Mxx E号 …` / v2 `@ctl:Mxx` / 壳块）：申报走 shell import→declared 通道，不当自由 POLICY 双记
  if (/@ctl\b|@ctl-end|codemap-shell/.test(body)) return null;
  const kind: ConstraintKind = COMMENT_ORDER_RX.test(body)
    ? 'ORDER'
    : COMMENT_BOUND_RX.test(body)
      ? 'BOUND'
      : COMMENT_EXCLUSIVE_RX.test(body)
        ? 'GUARD'
        : 'POLICY';
  let strength = 0;
  if (/必须|不得|务必|切勿/.test(body)) strength += 3;
  if (/只有|宁可|绝不能/.test(body)) strength += 2;
  if (/顺序|排序|先.+再/.test(body)) strength += 2;
  if (/否则|一旦/.test(body)) strength += 1;
  if (/不能|不要|禁止/.test(body)) strength += 1;
  // P3-3 跨文件契约：注释里明确"谁要遵守"——调用方义务 / 本函数对外保证
  // 先剥掉引号段：`"调用方必须…"` 这种是在**讨论**契约（元注释），不是契约本身
  const bare = body.replace(/"[^"]*"|「[^」]*」|'[^']*'|“[^”]*”/g, '');
  const contract: ConstraintHit['contract'] = CALLER_CONTRACT_RX.test(bare)
    ? 'caller'
    : CALLEE_CONTRACT_RX.test(bare)
      ? 'callee'
      : undefined;
  return {
    kind,
    line: lineNo,
    statement: `${label(kind)}：${clip(body)}`,
    confidence: 'exact',
    basis: 'comment',
    strength,
    ...(contract ? { contract } : {}),
  };
}

/**
 * 扫一个符号：先扫注释（最值钱），再扫体内代码；同 kind 只留第一条（行号最小）。
 * 返回按 kind 去重后的命中，最多 MAX_PER_SYMBOL 条。
 */
export function scanConstraints(input: ScanInput): ConstraintHit[] {
  const from = Math.max(1, input.line);
  const to = Math.min(input.lines.length, input.endLine || input.line);
  const hits: ConstraintHit[] = [];

  // 1) 注释：按行扫 doc 原文（doc 已属该符号，行号锚到符号首行附近即可——原文在字段里）
  const docLines = input.doc ? input.doc.split('\n') : [];
  let commentFound = 0;
  const withProbe = (h: ConstraintHit): ConstraintHit => {
    const probe = h.statement.replace(/^[^：]*：/, '').replace(/\s+/g, ' ').replace(/[*`]/g, '').trim().slice(0, 120);
    return { ...h, probe };
  };
  for (const dl of docLines) {
    if (commentFound >= MAX_COMMENT) break;
    const h = scanComment(dl, input.line);
    if (h) {
      hits.push(withProbe(h));
      commentFound++;
    }
  }

  // 2) 代码：逐行形态；正文里的注释行同样算（"为什么"常常紧贴代码，不是符号头注释）
  const COMMENT_LINE = /^\s*(\/\/+|\/\*+|\*+|#+)/;
  for (let i = from; i <= to; i++) {
    const ln = input.lines[i - 1] ?? '';
    if (COMMENT_LINE.test(ln)) {
      if (commentFound < MAX_COMMENT) {
        const hc = scanComment(ln, i);
        if (hc) {
          hits.push(withProbe(hc));
          commentFound++;
        }
      }
      continue;
    }
    const h = scanLine(ln, i);
    if (h) hits.push({ ...h, probe: ln.replace(/\s+/g, ' ').trim().slice(0, 160) });
  }

  // 3) 同一符号内"排序后再截断"＝典型组合约束，把排序那条升级成组合说明
  const order = hits.find((h) => h.kind === 'ORDER' && h.basis === 'code');
  const bound = hits.find((h) => h.kind === 'BOUND' && h.basis === 'code');
  if (order && bound && bound.line > order.line) {
    order.statement = `${order.statement}（先排序再截断：截断取的是排序后的前 N 条）`;
    order.confidence = 'exact';
  }

  // 4) 去重：非 POLICY 按 kind 只留一条（exact/注释优先）；POLICY 允许多条（"为什么"可以不止一句），
  //    按强度取前 3——一条 700 行的函数里，最值钱的往往是"只有…才…""宁可…不可…"那几句。
  const byKind = new Map<ConstraintKind, ConstraintHit>();
  for (const h of hits) {
    if (h.kind === 'POLICY') continue;
    const prev = byKind.get(h.kind);
    if (!prev) {
      byKind.set(h.kind, h);
      continue;
    }
    const better = (h.confidence === 'exact' && prev.confidence !== 'exact') || (h.basis === 'comment' && prev.basis !== 'comment');
    if (better) byKind.set(h.kind, h);
  }
  const policies = hits
    .filter((h) => h.kind === 'POLICY')
    .sort((a, b) => (b.strength ?? 0) - (a.strength ?? 0) || a.line - b.line)
    .slice(0, 3);
  const order_: ConstraintKind[] = ['VERSION', 'IDEMPOTENT', 'ORDER', 'BOUND', 'GUARD', 'POLICY'];
  return [...byKind.values(), ...policies]
    .sort((a, b) => order_.indexOf(a.kind) - order_.indexOf(b.kind) || a.line - b.line)
    .slice(0, MAX_PER_SYMBOL + 2);
}
