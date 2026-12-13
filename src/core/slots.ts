/**
 * 六槽位逻辑表达（step3）—— 一句逻辑＝一条可核对的断言。
 *
 * 为什么不用散文：散文每次重写都不一样，不可比、不可核。六个固定格子才谈得上 diff：
 *   purpose（存在的理由）/ input（吃进什么）/ output（吐出什么）
 *   guard（什么情况下不做）/ depends（相信谁）/ invariant（改不得的约束）
 *
 * 为什么挂在 body_hash 上：行号会漂，哈希不会。于是「hash 变、六格全同」＝纯重构，
 * 「guard 变了」＝行为变了。这是第一版的方块链接图给不了的东西。
 *
 * L0 只报结构事实（不出网）；它写的句子可能不好听，但每一句都能指到行。
 * 具体见 docs/设计-逻辑槽位与三方对照.md。
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { SqliteDatabase } from '../store/sqlite.js';
import { gitShow, repoPrefix } from './logic-diff.js';

export type SlotName = 'purpose' | 'input' | 'output' | 'guard' | 'depends' | 'invariant';
export const SLOT_NAMES: SlotName[] = ['purpose', 'input', 'output', 'guard', 'depends', 'invariant'];
export type SlotSource = 'mech' | 'llm' | 'human';

export interface Slot {
  slot: SlotName;
  text: string;
  source: SlotSource;
  /** 依据（行号区间/事实名）。没有依据的句子不许当结论。 */
  evidence: string | null;
}

export interface UnitSlots {
  path: string;
  unit: string | null;
  bodyHash: string;
  start: number;
  end: number;
  slots: Slot[];
}

const nowIso = (): string => new Date().toISOString();
const langOf = (file: string): string => (file.endsWith('.py') ? 'python' : 'typescript');

/**
 * 槽位引擎版本。L0 的措辞会变（今天"返回 X"，明天"返回 X 等 2 处"），
 * 旧缓存必须失效，否则改完引擎看不到效果。人手覆盖（human）永不失效。
 */
// 改一次 L0 的措辞就升一位：缓存按版本失效，否则看到的是旧句子（曾因此误判"input 没变"）
const ENGINE = 'l0.8';
const stamp = (family: SlotSource): string => (family === 'human' ? 'human' : `${family}@${ENGINE}`);
const baseFamily = (raw: string): SlotSource => (raw.startsWith('human') ? 'human' : raw.startsWith('llm') ? 'llm' : 'mech');

/** 项目在 git 仓库里的前缀（仓库根是 D:\DSH-workspace 时＝`dsh-CodeMap-MCP/`）。`git show` 要仓库相对路径。 */
const prefixCache = new Map<string, string>();
function repoPath(root: string, rel: string): string {
  let p = prefixCache.get(root);
  if (p === undefined) {
    p = repoPrefix(root);
    prefixCache.set(root, p);
  }
  return p ? `${p}${rel}` : rel;
}
const oneLine = (s: string, max = 60): string => {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};

/** 与 extract.ts 的 bodyHashOf **同一算法**，否则跨模块对不上号（单行加 w: 标弱证据）。 */
export function hashBody(text: string, start: number, end: number): string | null {
  const lines = text.split(/\r?\n/);
  if (!lines.length || start < 1) return null;
  const from = start - 1;
  const to = Math.max(from + 1, Math.min(lines.length, end));
  const body = lines.slice(from, to).join('\n');
  if (!body.trim()) return null;
  const h = createHash('sha1').update(body).digest('hex').slice(0, 16);
  return end > start ? h : `w:${h}`;
}

// ---------------------------------------------------------------- 在文本里定位符号

/**
 * 从声明行起配平**函数体**，返回结束行号（1-based）。
 * 关键坑：形参里的默认对象 `opts: {a} = {}` 会让"第一个 { 到第一个 }"误判成函数结束，
 * 所以先跳过参数表（括号深度 >0 的 {} 不算），再找真正的函数体。
 */
/** `{` 与它配对的 `}`（跳过字符串/注释）。只用来判"这段花括号是不是类型字面量"。 */
function matchBrace(text: string, start: number): number {
  let depth = 0;
  let quote: string | null = null;
  let block = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i]!;
    const n = text[i + 1];
    if (block) {
      if (c === '*' && n === '/') {
        block = false;
        i++;
      }
      continue;
    }
    if (quote) {
      if (c === '\\') i++;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '/' && n === '/') {
      const nl = text.indexOf('\n', i);
      if (nl < 0) return -1;
      i = nl;
      continue;
    }
    if (c === '/' && n === '*') {
      block = true;
      i++;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      quote = c;
      continue;
    }
    if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function braceEnd(lines: string[], from: number): number {  const text = lines.slice(from).join('\n');
  let pdepth = 0;
  let quote: string | null = null;
  let block = false;
  let bodyAt = -1;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    const n = text[i + 1];
    if (block) {
      if (c === '*' && n === '/') {
        block = false;
        i++;
      }
      continue;
    }
    if (quote) {
      if (c === '\\') i++;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '/' && n === '/') {
      const nl = text.indexOf('\n', i);
      if (nl < 0) break;
      i = nl;
      continue;
    }
    if (c === '/' && n === '*') {
      block = true;
      i++;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      quote = c;
      continue;
    }
    // 类型注解里的括号（如 `: Promise<void>`）不影响，但箭头函数的 `=> {` 要算
    if (c === '(') pdepth++;
    else if (c === ')') pdepth = Math.max(0, pdepth - 1);
    else if (c === '{' && pdepth === 0) {
      // 返回类型里可能也有花括号：`): UnitSlots | { error: string } {`
      // 一层 `{...}` 如果在同一行后面还跟着另一个 `{`，那它是类型字面量，不是函数体
      const close = matchBrace(text, i);
      const eol = text.indexOf('\n', close < 0 ? i : close);
      const rest = close < 0 ? '' : text.slice(close + 1, eol < 0 ? text.length : eol);
      if (close > 0 && /\{/.test(rest)) {
        i = close;
        continue;
      }
      bodyAt = i;
      break;
    } else if (c === ';' && pdepth === 0) {
      // 没有函数体（`const X = 1;`）
      return from + 1;
    }
  }
  if (bodyAt < 0) return from + 1;

  let depth = 0;
  quote = null;
  block = false;
  for (let i = bodyAt; i < text.length; i++) {
    const c = text[i]!;
    const n = text[i + 1];
    if (block) {
      if (c === '*' && n === '/') {
        block = false;
        i++;
      }
      continue;
    }
    if (quote) {
      if (c === '\\') i++;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '/' && n === '/') {
      const nl = text.indexOf('\n', i);
      if (nl < 0) break;
      i = nl;
      continue;
    }
    if (c === '/' && n === '*') {
      block = true;
      i++;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      quote = c;
      continue;
    }
    if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth === 0) return from + (text.slice(0, i).split('\n').length - 1) + 1;
    }
  }
  return lines.length;
}

/** python：靠缩进判结束。 */
function indentEnd(lines: string[], from: number): number {
  const base = (lines[from] ?? '').match(/^\s*/)?.[0].length ?? 0;
  for (let i = from + 1; i < lines.length; i++) {
    const s = lines[i] ?? '';
    if (!s.trim()) continue;
    const ind = s.match(/^\s*/)?.[0].length ?? 0;
    if (ind <= base) return i;
  }
  return lines.length;
}

/**
 * 在**任意一份文本**（通常是 base commit 的旧文件）里按名字找符号的行区间。
 * 这是"原来是什么逻辑"的唯一入口：历史没有存旧行区间，只能按名字回找。
 */
export function locateSymbol(text: string, name: string, lang = 'typescript'): { start: number; end: number } | null {
  const lines = text.split(/\r?\n/);
  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const py = lang === 'python';
  // ① 带关键字的声明（function/class/const/…）—— 调用点不会长这样
  const declRe = py
    ? new RegExp(`^(\\s*)(?:async\\s+)?(?:def|class)\\s+${esc}\\b`)
    : new RegExp(
        `^(\\s*)(?:export\\s+)?(?:default\\s+)?(?:declare\\s+)?(?:async\\s+)?(?:function\\s*\\*?|class|interface|type|enum|const|let|var)\\s+${esc}\\b`,
      );
  // ② 只有名字（类方法/对象成员）。**必须区分定义与调用**：调用行的括号不会在同一行闭合
  const bareRe = py
    ? null
    : new RegExp(
        `^(\\s*)(?:public\\s+|private\\s+|protected\\s+|static\\s+|async\\s+|get\\s+|set\\s+)*${esc}\\s*\\([^()]*\\)\\s*(?::[^{;]*)?\\{?\\s*$`,
      );

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    if (declRe.test(line)) {
      // `const X = ...` 这类单行声明：本行没有 `{` 且下一非空行也不是 `{` 就只算一行
      if (/^\s*(?:export\s+)?(?:declare\s+)?(?:const|let|var|type)\s/.test(line) && !line.includes('{')) {
        let k = i + 1;
        while (k < lines.length && !(lines[k] ?? '').trim()) k++;
        const next = (lines[k] ?? '').trim();
        if (!next.startsWith('{') && !next.startsWith('(')) return { start: i + 1, end: i + 1 };
      }
      return { start: i + 1, end: py ? indentEnd(lines, i) : braceEnd(lines, i) };
    }
    if (bareRe && bareRe.test(line)) {
      // 定义 vs 调用：名字后面必须真的接一个函数体（同行有 `{`，或下一非空行以 `{` 开头）
      const at = line.indexOf(name);
      const rest = at >= 0 ? line.slice(at + name.length) : '';
      let body = rest.includes('{') || rest.trimEnd().endsWith('=>');
      if (!body) {
        let k = i + 1;
        while (k < lines.length && !(lines[k] ?? '').trim()) k++;
        body = (lines[k] ?? '').trim().startsWith('{');
      }
      if (!body) continue; // 调用点，不是定义
      return { start: i + 1, end: braceEnd(lines, i) };
    }
  }
  return null;
}

// ---------------------------------------------------------------- L0：从函数体读结构事实

const STOP = new Set(
  `if for while switch catch return function typeof await new case do else try finally throw delete void
   forEach map filter some every reduce then push join split slice toString String Number Boolean Array Object
   JSON Promise console require import super this parseInt parseFloat setTimeout includes test exec replace trim
   keys values entries from of sort concat startsWith endsWith indexOf parse stringify
   get set has add delete min max now bind apply call`.split(/\s+/),
);

/** 紧贴声明上面的注释（比查库可靠：库里 doc 只覆盖有注释的那部分符号）。 */
function leadingComment(lines: string[], startLine: number): string | null {
  let i = startLine - 2;
  while (i >= 0 && !(lines[i] ?? '').trim()) i--;
  if (i < 0) return null;
  const s = (lines[i] ?? '').trim();
  if (s.endsWith('*/')) {
    const buf: string[] = [];
    while (i >= 0) {
      buf.unshift(lines[i] ?? '');
      if ((lines[i] ?? '').includes('/*')) break;
      i--;
    }
    return buf.join('\n');
  }
  if (s.startsWith('//') || s.startsWith('#')) {
    const buf: string[] = [];
    while (i >= 0 && /^\s*(?:\/\/|#)/.test(lines[i] ?? '')) {
      buf.unshift(lines[i]!);
      i--;
    }
    return buf.join('\n');
  }
  return null;
}

/** 函数体里**最外层**的 return（内层箭头函数的 return 不算这个函数的输出）。 */
function topReturns(body: string): string[] {
  const rows = [...body.matchAll(/^(\s*)return\s+([^;\n]*)/gm)].map((m) => ({ ind: m[1]!.length, expr: m[2]!.trim() }));
  if (!rows.length) return [];
  const min = Math.min(...rows.map((r) => r.ind));
  return rows.filter((r) => r.ind === min).map((r) => r.expr).filter(Boolean);
}

function splitTop(s: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = '';
  for (const c of s) {
    if ('([{<'.includes(c)) depth++;
    else if (')]}>'.includes(c)) depth--;
    if (c === ',' && depth === 0) {
      out.push(cur);
      cur = '';
    } else cur += c;
  }
  if (cur.trim()) out.push(cur);
  return out.map((x) => x.trim()).filter(Boolean);
}

/** 内联对象类型的字段名：`{path: string; unit?: string}` → `{path,unit}`。
 *  为什么要把字段名摊出来：形参名不变、只在类型里加一个字段（`opt.textCache`），
 *  原来那种"整段类型截前 14 字"会把它截掉，实测判成"input 没变"——加参数等于没加。 */
function inlineFields(type: string, max = 6): string[] {
  const out: string[] = [];
  for (const m of type.matchAll(/(?:^|[{;,(\s])([A-Za-z_$][\w$]*)\s*\??\s*:/g)) {
    if (m[1]) out.push(m[1]);
    if (out.length > max) break;
  }
  return out;
}

/** 签名 → input。只取形参名与注解，不猜语义。 */
function slotInput(body: string, lang: string): Slot {
  const head = body.split(/\r?\n/).slice(0, 6).join('\n');
  const open = head.indexOf('(');
  if (open < 0) return { slot: 'input', text: '无参数（模块级代码）', source: 'mech', evidence: '签名' };
  let depth = 0;
  let close = -1;
  for (let i = open; i < head.length; i++) {
    if (head[i] === '(') depth++;
    else if (head[i] === ')') {
      depth--;
      if (depth === 0) {
        close = i;
        break;
      }
    }
  }
  const raw = close > open ? head.slice(open + 1, close) : '';
  const params = splitTop(raw).map((p) => p.replace(/=.*$/s, '').trim()).filter(Boolean);
  if (!params.length) return { slot: 'input', text: '无参数', source: 'mech', evidence: '签名' };
  const shown = params.slice(0, 4).map((p) => {
    const name = p.split(/[:=\s]/)[0] ?? p;
    const type = p.match(/:\s*([^=,]+)/)?.[1]?.trim().replace(/^<.*$/, '[]') ?? '';
    if (type.startsWith('{')) {
      const fields = inlineFields(type);
      return fields.length ? `${name}{${fields.join(',')}}` : name;
    }
    return type ? `${name}:${oneLine(type, 14)}` : name;
  });
  const more = params.length > 4 ? ` 等 ${params.length} 个` : '';
  return { slot: 'input', text: oneLine(`吃 ${shown.join(', ')}${more}`, 112), source: 'mech', evidence: `签名 ${params.length} 参` };
}

function slotOutput(body: string): Slot {
  const bits: string[] = [];
  // 单行常量/赋值：它的"逻辑"就是这个值本身（版本号、阈值、正则都是这种单元），
  // 不把值报出来，"28 → 29"就会被当成纯重构——那是错的。
  const decl = /^\s*(?:export\s+)?(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*(?::[^=]+)?=\s*([\s\S]+)$/.exec(body.trim());
  if (decl && body.trim().split(/\r?\n/).length <= 3) {
    return { slot: 'output', text: oneLine(`值 ${decl[1]!.trim()}`, 72), source: 'mech', evidence: '常量值' };
  }
  const rets = topReturns(body).map((r) => (r === '{' || r === '(' || r.endsWith('{') ? '对象/记录' : r));
  if (rets.length) bits.push(`返回 ${oneLine(rets[0]!, 24)}${rets.length > 1 ? ` 等 ${rets.length} 处` : ''}`);
  else if (/^\s*return\b/m.test(body)) bits.push('无返回值（早退）');
  if (/\bthrow\b|\braise\b/.test(body)) bits.push('可能 throw');
  if (/\.(?:run|exec|insert|update|save|write|writeFile|appendFile)\s*\(/.test(body)) bits.push('写库/写盘');
  if (/\bres\.(?:end|write|writeHead)\s*\(/.test(body)) bits.push('回 HTTP');
  if (/localStorage\.|sessionStorage\./.test(body)) bits.push('写浏览器存储');
  if (!bits.length) bits.push('无显式返回（靠副作用）');
  return { slot: 'output', text: oneLine(bits.join(' · '), 72), source: 'mech', evidence: 'return/写入点' };
}

function slotGuard(body: string): Slot {
  // 报**条件原文**而不是"早退 N 处"：条件文案才是能对比的逻辑（"当 !bodyHash 时直接退出"）
  const conds = [...body.matchAll(/\bif\s*\(([^()]*)\)\s*\{?\s*(?:return|throw|continue|break)\b/g)]
    .map((m) => m[1]!.trim())
    .filter((s) => s.length > 2);
  const bits: string[] = [];
  if (conds.length) {
    bits.push(`当 ${conds.slice(0, 2).map((c) => oneLine(c, 20)).join('；')} 时直接退出`);
    if (conds.length > 2) bits.push(`另有 ${conds.length - 2} 处早退`);
  }
  const nn = (body.match(/\?\?/g) ?? []).length + (body.match(/\?\./g) ?? []).length;
  if (!conds.length && nn) bits.push(`空值兜底 ${nn} 处`);
  if (/\btry\s*\{/.test(body)) bits.push('有 try/catch');
  if (!bits.length) bits.push('无早退（直线执行）');
  return { slot: 'guard', text: oneLine(`不做：${bits.join(' · ')}`, 72), source: 'mech', evidence: 'if/throw 条件原文' };
}

function slotDepends(body: string, self: string | null): Slot {
  const counts = new Map<string, number>();
  // 只认"裸调用"：`db.prepare(` 这种属性调用归到 SQL 标记里，不用当依赖名
  for (const m of body.matchAll(/(?:^|[^.\w$])([A-Za-z_$][\w$]*)\s*\(/gm)) {
    const n = m[1]!;
    if (n === self || STOP.has(n)) continue;
    counts.set(n, (counts.get(n) ?? 0) + 1);
  }
  const top = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 3);
  const bits = top.map(([n, c]) => (c > 1 ? `${n}×${c}` : n));
  if (/db\.(?:prepare|exec)\s*\(/.test(body)) bits.push('SQL 直连');
  const all = [...counts.keys()].sort();
  if (!bits.length) return { slot: 'depends', text: '不调用外部函数', source: 'mech', evidence: 'calls:' };
  return {
    slot: 'depends',
    // 文字只放最常用的 3 个；**全集塞 evidence**，新增一个单次调用也能被 diff 抓到
    text: oneLine(`依赖 ${bits.join(', ')}　共 ${all.length} 个`, 72),
    source: 'mech',
    evidence: `calls:${all.join(',')}`.slice(0, 900),
  };
}

function slotInvariant(body: string): Slot {
  const bits: string[] = [];
  if (/transaction|BEGIN\b|COMMIT\b/i.test(body)) bits.push('事务边界');
  if (/for\s*\(|while\s*\(|\.forEach\s*\(/.test(body)) bits.push('全量遍历');
  if (/\.sort\s*\(/.test(body)) bits.push('依赖排序');
  if (/new\s+(?:Map|Set)\s*\(/.test(body)) bits.push('去重/索引');
  if (/catch\s*(?:\([^)]*\))?\s*\{\s*\}/.test(body)) bits.push('吞异常');
  if (/\bawait\b/.test(body)) bits.push('异步顺序');
  if (!bits.length) return { slot: 'invariant', text: 'L0 未识别到结构约束（需 L1 或人写）', source: 'mech', evidence: null };
  return { slot: 'invariant', text: oneLine(`改不得：${bits.join(' · ')}`, 60), source: 'mech', evidence: '结构信号' };
}

function slotPurpose(doc: string | null, unit: string | null): Slot {
  const cleaned = (doc ?? '')
    .replace(/\/\*+|\*+\//g, ' ') // 去掉 /* */ 标记
    .split(/\r?\n/)
    .map((s) => s.replace(/^[\s*/#]+/, '').trim())
    .filter((s) => s.length > 3)
    .join(' ');
  if (cleaned) {
    // 取第一句（。；），没有标点就截断——不要把整段注释塞进一格
    const sentence = cleaned.split(/[。；;]/)[0]!.trim();
    return { slot: 'purpose', text: oneLine(sentence || cleaned, 72), source: 'mech', evidence: '注释首句' };
  }
  return {
    slot: 'purpose',
    text: `${unit ?? '本文件'}（无注释，purpose 待写）`,
    source: 'mech',
    evidence: null,
  };
}

/** L0：只读这段函数体（外加注释），产出六格。不出网、不猜语义。 */
export function l0Slots(body: string, opt: { unit?: string | null; lang?: string; doc?: string | null } = {}): Slot[] {
  const unit = opt.unit ?? null;
  const doc = opt.doc ?? null;
  return [
    slotPurpose(doc, unit),
    slotInput(body, opt.lang ?? 'typescript'),
    slotOutput(body),
    slotGuard(body),
    slotDepends(body, unit),
    slotInvariant(body),
  ];
}

// ---------------------------------------------------------------- 存 / 取 / 比

export function saveSlots(db: SqliteDatabase, eid: number | null, us: UnitSlots): void {
  const at = nowIso();
  const find = db.prepare(
    'SELECT id, source FROM logic_slots WHERE path = ? AND IFNULL(unit, \'\') = ? AND body_hash = ? AND slot = ?',
  );
  const upd = db.prepare('UPDATE logic_slots SET text = ?, source = ?, evidence = ?, at = ?, eid = COALESCE(?, eid) WHERE id = ?');
  const ins = db.prepare(
    'INSERT INTO logic_slots (eid, path, unit, body_hash, slot, text, source, evidence, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
  );
  for (const s of us.slots) {
    const row = find.get(us.path, us.unit ?? '', us.bodyHash, s.slot) as { id: number; source: string } | undefined;
    if (row?.source === 'human') continue; // L2 人手覆盖过，自动刷新不许盖回去
    if (row) upd.run(s.text, stamp(s.source), s.evidence, at, eid, row.id);
    else ins.run(eid, us.path, us.unit, us.bodyHash, s.slot, s.text, stamp(s.source), s.evidence, at);
  }
}

function loadCached(db: SqliteDatabase, us: Omit<UnitSlots, 'slots'>): Slot[] | null {
  const rows = db
    .prepare(
      `SELECT slot, text, source, evidence FROM logic_slots
       WHERE path = ? AND IFNULL(unit, '') = ? AND body_hash = ?`,
    )
    .all(us.path, us.unit ?? '', us.bodyHash) as Array<{ slot: string; text: string; source: string; evidence: string | null }>;
  // 引擎版本对不上就当没缓存（人手覆盖的除外）
  const usable = rows.filter((r) => r.source === 'human' || r.source === stamp('mech') || r.source === stamp('llm'));
  if (usable.length < SLOT_NAMES.length) return null;
  const byName = new Map(usable.map((r) => [r.slot, r]));
  const out: Slot[] = [];
  for (const n of SLOT_NAMES) {
    const r = byName.get(n);
    if (!r) return null;
    out.push({ slot: n, text: r.text, source: baseFamily(r.source), evidence: r.evidence });
  }
  return out;
}

function docOf(db: SqliteDatabase, eid: number | null): string | null {
  if (!eid) return null;
  const r = db.prepare("SELECT value FROM element_fields WHERE eid = ? AND key IN ('doc','head_doc') ORDER BY key LIMIT 1").get(eid) as
    | { value: string | null }
    | undefined;
  if (!r?.value) return null;
  try {
    const v: unknown = JSON.parse(r.value);
    return typeof v === 'string' ? v : null;
  } catch {
    return r.value;
  }
}

function currentRange(db: SqliteDatabase, file: string, unit: string | null): { start: number; end: number } | null {
  if (!unit) return null;
  const r = db
    .prepare(
      `SELECT cl.start_line, cl.end_line FROM code_locations cl
       JOIN elements e ON e.eid = cl.eid
       WHERE cl.path = ? AND e.name = ? ORDER BY cl.start_line LIMIT 1`,
    )
    .get(file, unit) as { start_line: number; end_line: number } | undefined;
  return r ? { start: r.start_line, end: r.end_line } : null;
}

/**
 * 取某单元在某个状态下的六格。`commit` 给了就在那份历史文本里按名字回找（"原来"），
 * 否则用现行索引的行区间（"现在"）。命中缓存就不再算。
 */
export function slotsFor(
  db: SqliteDatabase,
  root: string,
  opt: { path: string; unit?: string | null; commit?: string | null; eid?: number | null; textCache?: Map<string, string | null> },
): UnitSlots | { error: string } {
  const file = opt.path;
  const unit = opt.unit ?? null;
  // 分组时要对同一批文件问很多次"原来长什么样"：git spawn 一次就够，别每个单元 spawn 一次
  const ck = `${opt.commit ?? '@work'}:${file}`;
  const cachedText = opt.textCache?.has(ck) ? opt.textCache.get(ck) : undefined;
  const text = cachedText !== undefined ? cachedText : opt.commit ? gitShow(root, opt.commit, repoPath(root, file)) : (() => {
    try {
      return readFileSync(path.join(root, file), 'utf8');
    } catch {
      return null;
    }
  })();
  if (opt.textCache && cachedText === undefined) opt.textCache.set(ck, text);
  if (!text) return { error: opt.commit ? `base ${opt.commit} 里没有 ${file}` : `读不到 ${file}` };

  const lines = text.split(/\r?\n/);
  const found = locateSymbol(text, unit ?? '', langOf(file));
  // base 那一侧找不到这个符号＝这个符号是新增的，没有「原来」；绝不能退化成整个文件
  if (opt.commit && unit && !found) return { error: `base ${opt.commit} 里没有 ${file}#${unit}（新增符号，没有"原来"）` };
  const range = opt.commit ? found : (currentRange(db, file, unit) ?? found);
  const start = range?.start ?? 1;
  const end = range?.end ?? lines.length;
  const bodyHash = hashBody(text, start, end);
  if (!bodyHash) return { error: `${file}${unit ? '#' + unit : ''} 区间为空，无法哈希` };

  // 区间可信度：起点必须**看得到这个符号名**。索引过期时区间会漂到别的函数中间，
  // 那时宁可说"可疑"，也不能拿一段别人的代码冒充这单元的逻辑。
  const win = lines.slice(start - 1, Math.min(start + 3, end)).join(' ');
  if (unit) {
    const named = new RegExp(`(?:^|[^\\w$])${unit.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:[^\\w$]|$)`).test(win);
    if (!named) {
      return { error: `${file}#${unit} 的区间 ${start}-${end} 里看不到这个符号名（索引过期或区间可疑，先 codemap extract）` };
    }
  }
  const head = lines.slice(start - 1, Math.min(start + 2, end)).map((s) => s.trim()).filter(Boolean)[0] ?? '';
  if (unit && /^(?:if|for|while|switch|return|throw|else|case|try|catch|finally|\}|\{|\)|const\s*\[)/.test(head)) {
    return { error: `${file}#${unit} 的行区间 ${start}-${end} 不像函数开头（索引区间可疑，先 codemap extract）` };
  }

  const base = { path: file, unit, bodyHash, start, end };
  const cached = loadCached(db, base);
  if (cached) return { ...base, slots: cached };

  const body = lines.slice(start - 1, Math.max(start, end)).join('\n');
  // 注释先看源码上方（最准），库里 doc 作兜底
  const doc = docOf(db, opt.eid ?? null) ?? leadingComment(lines, start);
  const slots = l0Slots(body, { unit, lang: langOf(file), doc });

  let eid = opt.eid ?? null;
  if (eid === null && unit) {
    const r = db.prepare('SELECT eid FROM elements WHERE ref LIKE ? LIMIT 1').get(`%:symbol:${file}#${unit}`) as
      | { eid: number }
      | undefined;
    eid = r?.eid ?? null;
  }
  const us: UnitSlots = { ...base, slots };
  saveSlots(db, eid, us);
  return us;
}

// ---------------------------------------------------------------- 槽位 diff → 语义等级

export type SemanticLevel = 'refactor' | 'contract' | 'behavior' | 'dependency';

export interface SlotChange {
  slot: SlotName;
  before: string;
  after: string;
  /** 集合级差异（如依赖里多了谁）：文字相同但集合变了也要报 */
  note?: string;
}

function callsOf(evidence: string | null): string[] | null {
  if (!evidence || !evidence.startsWith('calls:')) return null;
  const s = evidence.slice(6).trim();
  return s ? s.split(',') : [];
}

export function diffSlots(before: UnitSlots | null, after: UnitSlots | null): SlotChange[] {
  if (!before || !after) return [];
  const b = new Map(before.slots.map((s) => [s.slot, s]));
  const out: SlotChange[] = [];
  for (const a of after.slots) {
    const old = b.get(a.slot);
    if (!old) continue;
    // 依赖那格的文字可能只差个计数，真正多出来的名字要在 note 里说清
    const bs = callsOf(old.evidence);
    const as = callsOf(a.evidence);
    let note: string | undefined;
    if (bs && as) {
      const added = as.filter((n) => !bs.includes(n));
      const gone = bs.filter((n) => !as.includes(n));
      if (added.length || gone.length) {
        note = `调用 ${[added.length ? `+${added.join(',')}` : '', gone.length ? `-${gone.join(',')}` : ''].filter(Boolean).join(' ')}`;
      }
    }
    if (old.text !== a.text || note) {
      out.push({ slot: a.slot, before: old.text, after: a.text, note });
    }
  }
  return out;
}

/** 动了哪一格 → 这是什么性质的变更。没动＝纯重构（可验证 AI 的"我只重构"）。 */
export function semanticLevel(changed: SlotName[]): SemanticLevel {
  if (!changed.length) return 'refactor';
  if (changed.some((s) => s === 'guard' || s === 'invariant' || s === 'purpose')) return 'behavior';
  if (changed.some((s) => s === 'input' || s === 'output')) return 'contract';
  return 'dependency';
}

const LEVEL_ZH: Record<SemanticLevel, string> = {
  refactor: '纯重构',
  contract: '契约变',
  behavior: '行为变',
  dependency: '依赖变',
};

export function renderSlots(us: UnitSlots, title?: string): string {
  const L: string[] = [];
  L.push(`${title ?? `${us.path}${us.unit ? '#' + us.unit : ''}`}  [${us.bodyHash}] 行 ${us.start}-${us.end}`);
  for (const s of us.slots) L.push(`  ${s.slot.padEnd(9)} ${s.text}${s.evidence ? `　（${s.evidence}）` : ''}`);
  return L.join('\n');
}

export function renderSlotDiff(before: UnitSlots | null, after: UnitSlots | null): string {
  if (!before || !after) return '（缺一侧，无法对照）';
  const changed = diffSlots(before, after);
  const level = semanticLevel(changed.map((c) => c.slot));
  const L: string[] = [];
  L.push(`${after.path}${after.unit ? '#' + after.unit : ''}  →  ${LEVEL_ZH[level]}（${level}）`);
  if (!changed.length) {
    L.push('  六格全同：这段代码改了写法，但断言没变。');
  } else {
    for (const c of changed) {
      L.push(`  原来  ${c.slot.padEnd(9)} ${c.before}`);
      L.push(`  现在  ${' '.repeat(9)} ${c.after}${c.note ? `　（${c.note}）` : ''}`);
    }
    L.push(`  只动了 ${changed.map((c) => c.slot).join(', ')}；其余 ${SLOT_NAMES.length - changed.length} 格未变。`);
  }
  return L.join('\n');
}
