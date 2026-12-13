/**
 * 依赖假设（P2/P3）：**改 A 会不会把 B 的正常逻辑改坏**。
 *
 * 用户口径（2026-10-24）：A 改对了、新增部分也按需求对了，风险在于 **B 还在按 A 的旧保证写**。
 * 所以这里不判 A 对错，只回答两件事：
 *   1. A 现在对外**提供**哪些保证（A 身上的约束）；
 *   2. 谁在**依赖**这些保证——三档证据，从强到弱：
 *      ① usage     ：B 真的对 A 的返回值做了顺序敏感操作（`[0]`/`.at(0)`/`.slice(0,`/`.find(`/解构首项）；
 *      ② constraint：B 自己也有同类约束；
 *      ③ comment   ：B 的注释里提到同类关键词。
 *
 * P3-1 加了 usage：关键词猜"B 关心顺序"太糙，直接看调用点怎么用返回值。
 * 代价：只认"赋值后 40 行内取首项/切片"，跨函数传递不追——宁可漏，不可错。
 */

import type { SqliteDatabase } from '../store/sqlite.js';
import { elementFileOf } from './code-file.js';

export interface Provided {
  eid: number;
  kind: string;
  statement: string;
  site: string;
  /** P3-3 契约：caller＝A 要求调用方遵守；callee＝A 承诺给调用方 */
  contract?: 'caller' | 'callee';
}

export interface AssumptionHit {
  /** 谁在依赖（调用方 B） */
  onEid: number;
  onName: string;
  onFile: string | null;
  onLine: number | null;
  via: 'calls' | 'triggers';
  /** 匹配上的保证类别（多类合并时用 / 连接） */
  kind: string;
  /** 证据类型 */
  evidence: 'usage' | 'contract' | 'constraint' | 'comment';
  /** strong＝看到返回值被取首项/切片（含间接）；medium＝A 的注释写了调用方契约；weak＝关键词 */
  strength: 'strong' | 'medium' | 'weak';
  /** 一句话证据（原文片段 / 调用链） */
  why: string;
  /** usage 证据所在行号（1-based） */
  at?: number;
}

export interface AssumptionReport {
  provided: Provided[];
  dependents: AssumptionHit[];
}

/** P4：契约核验——某个调用点是否满足 A 声明的"调用方义务" */
export interface CallerCheck {
  onEid: number;
  onName: string;
  onFile: string | null;
  /** 调用点行号（1-based） */
  at: number;
  verdict: 'satisfied' | 'violated' | 'unknown';
  /** 依据（实参原文 / 变量来源 / 无法判定的原因） */
  why: string;
  /** P5：调用方 B 的测试线索——有断言级覆盖时，跑测试能证实/证伪 */
  coverage?: { tests: string[]; asserted: string[] };
}

function arrField(db: SqliteDatabase, eid: number, key: string): string[] {
  const raw = field(db, eid, key);
  if (!raw) return [];
  try {
    const v = JSON.parse(raw) as unknown;
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

/** 各类保证在"调用方"一侧的关键词（注释/约束原文里出现就算线索） */
const KIND_KEYWORDS: Record<string, RegExp> = {
  ORDER: /顺序|排序|有序|首个|第一条|前后|先后/,
  BOUND: /上限|最多|不超过|条数|截断|长度/,
  VERSION: /版本|并发|乐观锁|冲突/,
  IDEMPOTENT: /幂等|重复|重跑|多次/,
  GUARD: /前置|校验|必须先|要求|禁止/,
  POLICY: /必须|不得|只能|只有|否则/,
};

function field(db: SqliteDatabase, eid: number, key: string): string {
  const r = db.prepare('SELECT value FROM element_fields WHERE eid = ? AND key = ?').get(eid, key) as
    | { value: string }
    | undefined;
  if (!r) return '';
  try {
    const v = JSON.parse(r.value) as unknown;
    return typeof v === 'string' ? v : JSON.stringify(v);
  } catch {
    return r.value;
  }
}

function constraintsOn(db: SqliteDatabase, dstEid: number): Provided[] {
  const rows = db
    .prepare(
      `SELECT c.eid,
              (SELECT json_extract(value,'$') FROM element_fields WHERE eid=c.eid AND key='kind') kind,
              (SELECT json_extract(value,'$') FROM element_fields WHERE eid=c.eid AND key='statement') statement,
              (SELECT json_extract(value,'$') FROM element_fields WHERE eid=c.eid AND key='site') site,
              (SELECT json_extract(value,'$') FROM element_fields WHERE eid=c.eid AND key='contract') contract
       FROM relations r JOIN elements c ON c.eid = r.src AND c.type = 'constraint'
       WHERE r.dst = ? AND r.kind = 'references' AND c.deleted_at IS NULL AND c.state != 'missing'`,
    )
    .all(dstEid) as Array<{ eid: number; kind: string | null; statement: string | null; site: string | null; contract: string | null }>;
  return rows.map((r) => ({
    eid: r.eid,
    kind: r.kind ?? '',
    statement: r.statement ?? '',
    site: r.site ?? '',
    ...(r.contract === 'caller' || r.contract === 'callee' ? { contract: r.contract } : {}),
  }));
}

const esc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** 调用点用法（强证据）：B 把 A 的返回值当有序列表用（取首项 / 切片 / find / 解构首项） */
function detectOrderUsage(db: SqliteDatabase, bEid: number, aName: string): { why: string; at: number } | null {
  const f = elementFileOf(db, bEid);
  if (!f) return null;
  const name = aName.includes('.') ? aName.split('.').pop()! : aName;
  if (!name) return null;
  const callRx = new RegExp(`\\b${esc(name)}\\s*\\(`);
  const CHAIN = /\)\s*(\[\s*0\s*\]|\.at\(\s*0\s*\)|\.slice\(\s*0\s*,|\.find\()/;
  const from = Math.max(0, f.start - 1);
  const to = Math.min(f.end, f.lines.length);
  for (let i = from; i < to; i++) {
    const line = f.lines[i] ?? '';
    if (!callRx.test(line)) continue;
    // ① 链式：A(...)[0] / A(...).at(0) / A(...).slice(0, / A(...).find(
    const atCall = line.search(callRx);
    if (CHAIN.test(line.slice(atCall))) {
      return { why: `对返回值直接取首项/切片：${line.trim().slice(0, 80)}`, at: i + 1 };
    }
    // ② 解构：const [first] = A(...)
    const destr = new RegExp(`(?:const|let|var)\\s*\\[\\s*([A-Za-z_$][\\w$]*)[^\\]]*\\]\\s*=\\s*(?:await\\s+)?${esc(name)}\\s*\\(`);
    if (destr.test(line)) return { why: `解构首项：${line.trim().slice(0, 80)}`, at: i + 1 };
    // ③ 赋值后 40 行内取首项/切片/find
    const m = line.match(new RegExp(`(?:const|let|var)?\\s*([A-Za-z_$][\\w$]*)\\s*=\\s*(?:await\\s+)?${esc(name)}\\s*\\(`));
    if (!m) continue;
    const v = m[1]!;
    const useRx = new RegExp(`\\b${esc(v)}\\s*(\\[\\s*0\\s*\\]|\\.at\\(\\s*0\\s*\\)|\\.shift\\(|\\.slice\\(\\s*0\\s*,|\\.find\\()`);
    const end = Math.min(to, i + 41);
    for (let j = i + 1; j < end; j++) {
      const l = f.lines[j] ?? '';
      if (useRx.test(l)) return { why: `${v} 取了首项/切片：${l.trim().slice(0, 80)}`, at: j + 1 };
    }
  }
  return null;
}

/** 过程间追一层到两跳：B 把 A 的结果传给 helper，helper 再传下去，最后谁对参数取首项/切片 */
const FN_SKIP = new Set(['if', 'for', 'while', 'switch', 'return', 'catch', 'function', 'console', 'JSON', 'Object', 'Math', 'Number', 'String', 'Array', 'Promise']);
const ORDER_USE = (param: string): RegExp =>
  new RegExp(`\\b${esc(param)}\\s*(\\[\\s*0\\s*\\]|\\.at\\(\\s*0\\s*\\)|\\.shift\\(|\\.slice\\(\\s*0\\s*,|\\.find\\()`);

/** 按名字找同项目函数，取 signature 的第一个参数名 */
function helperOf(db: SqliteDatabase, name: string, proj: number | null): { eid: number; param: string } | null {
  const h = db
    .prepare(
      `SELECT e.eid, (SELECT json_extract(value,'$') FROM element_fields WHERE eid=e.eid AND key='signature') sig
       FROM elements e WHERE e.type='code_symbol' AND e.name=? AND e.deleted_at IS NULL AND e.project_id IS ?
       ORDER BY e.eid LIMIT 1`,
    )
    .get(name, proj) as { eid: number; sig: string | null } | undefined;
  if (!h?.sig) return null;
  const pm = h.sig.match(/\(([^)]*)\)/);
  const param = pm?.[1]?.split(',')[0]?.trim().split(/[:\s=?]/)[0];
  if (!param || param === '_') return null;
  return { eid: h.eid, param };
}

/** 在某个函数体里找 param 的顺序敏感用法；返回命中位置（1-based 行号） */
function orderUseIn(db: SqliteDatabase, symEid: number, param: string): { line: number; rel: string } | null {
  const hf = elementFileOf(db, symEid);
  if (!hf) return null;
  const rx = ORDER_USE(param);
  const from = Math.max(0, hf.start - 1);
  const to = Math.min(hf.end, hf.lines.length);
  for (let i = from; i < to; i++) {
    if (rx.test(hf.lines[i] ?? '')) {
      return { line: i + 1, rel: hf.abs.split(/[\\/]/).slice(-2).join('/') };
    }
  }
  return null;
}

/**
 * 递归找"把参数继续传下去"的下一跳（最多 maxHops 跳）。
 * 命中返回调用链与位置；不命中返回 null。
 */
function walkChain(
  db: SqliteDatabase,
  symEid: number,
  param: string,
  hops: number,
  maxHops: number,
  trail: string[],
  seen: Set<number>,
): { why: string; at: number } | null {
  const hit = orderUseIn(db, symEid, param);
  if (hit) {
    return { why: `${trail.join(' → ')} → ${param} 取首项（${hit.rel}:${hit.line}）`, at: 0 };
  }
  if (hops >= maxHops) return null;
  const hf = elementFileOf(db, symEid);
  if (!hf) return null;
  const proj = (db.prepare('SELECT project_id FROM elements WHERE eid = ?').get(symEid) as { project_id: number | null } | undefined)?.project_id ?? null;
  const callRx = new RegExp(`\\b([A-Za-z_$][\\w$]*)\\s*\\(\\s*${esc(param)}\\b\\s*[,)]`);
  const from = Math.max(0, hf.start - 1);
  const to = Math.min(hf.end, hf.lines.length);
  for (let i = from; i < to; i++) {
    const m = (hf.lines[i] ?? '').match(callRx);
    const fn = m?.[1];
    if (!fn || FN_SKIP.has(fn)) continue;
    const next = helperOf(db, fn, proj);
    if (!next || seen.has(next.eid)) continue;
    seen.add(next.eid);
    const r = walkChain(db, next.eid, next.param, hops + 1, maxHops, [...trail, `${fn}(${next.param})`], seen);
    if (r) return { ...r, at: 0 };
  }
  return null;
}

function detectIndirectUsage(db: SqliteDatabase, bEid: number, aName: string, maxHops = 2): { why: string; at: number } | null {
  const f = elementFileOf(db, bEid);
  if (!f) return null;
  const name = aName.includes('.') ? aName.split('.').pop()! : aName;
  if (!name) return null;
  const proj = (db.prepare('SELECT project_id FROM elements WHERE eid = ?').get(bEid) as { project_id: number | null } | undefined)?.project_id ?? null;
  const asg = new RegExp(`(?:const|let|var)?\\s*([A-Za-z_$][\\w$]*)\\s*=\\s*(?:await\\s+)?${esc(name)}\\s*\\(`);
  const from = Math.max(0, f.start - 1);
  const to = Math.min(f.end, f.lines.length);
  for (let i = from; i < to; i++) {
    const v = (f.lines[i] ?? '').match(asg)?.[1];
    if (!v) continue;
    const end = Math.min(to, i + 41);
    for (let j = i + 1; j < end; j++) {
      const fn = (f.lines[j] ?? '').match(new RegExp(`\\b([A-Za-z_$][\\w$]*)\\s*\\(\\s*${esc(v)}\\b\\s*[,)]`))?.[1];
      if (!fn || FN_SKIP.has(fn)) continue;
      const first = helperOf(db, fn, proj);
      if (!first) continue;
      const hit = walkChain(db, first.eid, first.param, 1, maxHops, [`把 ${name} 的结果传给 ${fn}(${first.param})`], new Set([first.eid]));
      if (hit) return { why: hit.why, at: j + 1 };
    }
  }
  return null;
}

/**
 * 给定改点 A，返回：A 提供的保证 + 可能在依赖它的调用方（推断）。
 * `limit` 只限返回条数，不影响判定。
 */
export function assumptionsOf(db: SqliteDatabase, eid: number, limit = 6): AssumptionReport {
  const provided = constraintsOn(db, eid);
  if (!provided.length) return { provided: [], dependents: [] };
  const kinds = [...new Set(provided.map((p) => p.kind))].filter(Boolean);
  const aName = (db.prepare('SELECT name FROM elements WHERE eid = ?').get(eid) as { name: string } | undefined)?.name ?? '';

  const callers = db
    .prepare(
      `SELECT r.src AS eid, r.kind AS via, e.name
       FROM relations r JOIN elements e ON e.eid = r.src
       WHERE r.dst = ? AND r.kind IN ('calls','triggers') AND r.status = 'active'
       ORDER BY r.kind, e.eid LIMIT 20`,
    )
    .all(eid) as Array<{ eid: number; via: 'calls' | 'triggers'; name: string }>;

  const grouped = new Map<number, AssumptionHit & { kinds: string[] }>();
  // P3-3：A 的注释里写明"调用方必须…"——所有调用方都成了契约承担方（跨文件同样适用）
  const callerContract = provided.find((p) => p.contract === 'caller');
  for (const b of callers) {
    const bConstraints = constraintsOn(db, b.eid);
    const bDoc = field(db, b.eid, 'doc');
    const usage = aName ? detectOrderUsage(db, b.eid, aName) : null;
    // 过程间：直接用法没命中时，看是否把结果转给 helper、helper 再传下去（最多两跳，含跨文件）
    const indirect = !usage && aName ? detectIndirectUsage(db, b.eid, aName, 2) : null;
    const useEvidence = usage ?? indirect;
    const file = field(db, b.eid, 'file') || null;
    const line = Number(field(db, b.eid, 'line')) || null;

    const addHit = (evidence: AssumptionHit['evidence'], kind: string, why: string, at?: number): void => {
      const strength: AssumptionHit['strength'] =
        evidence === 'usage' ? 'strong' : evidence === 'contract' ? 'medium' : 'weak';
      const cur = grouped.get(b.eid);
      if (cur) {
        if (!cur.kinds.includes(kind)) cur.kinds.push(kind);
        const rank = { strong: 3, medium: 2, weak: 1 };
        if (rank[strength] > rank[cur.strength]) {
          cur.evidence = evidence;
          cur.strength = strength;
          cur.why = why;
          cur.at = at;
        }
        return;
      }
      grouped.set(b.eid, {
        onEid: b.eid,
        onName: b.name,
        onFile: file,
        onLine: line,
        via: b.via,
        kind,
        evidence,
        strength,
        why,
        ...(at ? { at } : {}),
        kinds: [kind],
      });
    };

    // 1) 用法最强：B 真的在按顺序用（含经 helper 两跳）
    if (useEvidence) {
      addHit(
        'usage',
        'ORDER',
        usage ? `B 把 ${aName} 的返回值当有序列表用：${usage.why}` : `B ${indirect!.why}`,
        useEvidence.at,
      );
      continue;
    }
    // 2) A 的文档契约（"调用方必须…"）：调用方是契约承担方——但只说明"要遵守"，不说明"做到了"
    if (callerContract) {
      addHit(
        'contract',
        callerContract.kind,
        `A 的注释要求调用方：${callerContract.statement.replace(/^[^：]*：/, '').slice(0, 70)}（是否满足未验）`,
      );
      continue;
    }
    // 3) 弱证据：B 也有同类规则 / B 的注释提到
    for (const kind of kinds) {
      const kw = KIND_KEYWORDS[kind];
      if (!kw) continue;
      const same = bConstraints.find((c) => c.kind === kind);
      if (same) {
        addHit('constraint', kind, `B 自己也有 ${kind} 规则：${same.statement.replace(/^[^：]*：/, '').slice(0, 60)}`);
      } else if (bDoc && kw.test(bDoc)) {
        addHit('comment', kind, `B 的注释提到：${bDoc.replace(/\s+/g, ' ').slice(0, 70)}`);
      }
    }
  }
  const dependents: AssumptionHit[] = [];
  const rank = { strong: 3, medium: 2, weak: 1 };
  for (const g of [...grouped.values()].sort((a, b) => rank[b.strength] - rank[a.strength])) {
    const { kinds: ks, ...rest } = g;
    dependents.push({ ...rest, kind: ks.length > 1 ? ks.join('/') : ks[0]! });
    if (dependents.length >= limit) break;
  }
  return { provided, dependents };
}

// ---------------- P4：契约核验（调用方是否满足 A 的义务） ----------------

type Need = 'nonempty' | 'sorted' | 'positive' | 'nonnull' | 'generic';

/** 从契约原文猜"要求什么"；猜不出就 generic（只能报 unknown） */
function needOf(statement: string): Need {
  const s = statement.replace(/\s+/g, ' ');
  if (/非空|不为空|非空数组|not empty|non-empty/i.test(s)) return 'nonempty';
  if (/有序|排序|sorted|in order/i.test(s)) return 'sorted';
  if (/正数|大于 ?0|> ?0|positive/i.test(s)) return 'positive';
  if (/非 ?null|not null|不能为 ?null/i.test(s)) return 'nonnull';
  return 'generic';
}

/** 解析一行里某次调用的实参（单行平衡括号；跨行调用一律 unknown） */
function parseCallArgs(line: string, openIdx: number): string[] | null {
  let depth = 0;
  let cur = '';
  const args: string[] = [];
  for (let i = openIdx; i < line.length; i++) {
    const ch = line[i]!;
    if (ch === '(') {
      depth++;
      if (depth === 1) continue;
    } else if (ch === ')') {
      depth--;
      if (depth === 0) {
        if (cur.trim()) args.push(cur.trim());
        return args;
      }
    } else if (ch === ',' && depth === 1) {
      args.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  return null; // 单行没到闭合括号：多半跨行，不猜
}

function evalArg(lines: string[], callLine: number, arg: string, need: Need): { verdict: CallerCheck['verdict']; why: string } {
  const a = arg
    .trim()
    .replace(/^await\s+/, '')
    .replace(/^\((.*)\)$/s, '$1')
    .trim();
  if (need === 'generic') return { verdict: 'unknown', why: '契约没有可静态核对的形态（只记了义务）' };
  if (need === 'nonnull' && /^(null|undefined)$/.test(a)) return { verdict: 'violated', why: '实参是 null/undefined' };
  const arr = a.match(/^\[([\s\S]*)\]$/);
  if (arr) {
    if (need === 'nonempty') {
      return arr[1]!.trim()
        ? { verdict: 'satisfied', why: '实参是非空数组字面量' }
        : { verdict: 'violated', why: '实参是空数组 []' };
    }
  }
  if (need === 'positive' && /^-?\d+(\.\d+)?$/.test(a)) {
    return Number(a) > 0
      ? { verdict: 'satisfied', why: `实参 ${a} > 0` }
      : { verdict: 'violated', why: `实参 ${a} ≤ 0` };
  }
  if (need === 'sorted' && /\.sort\(/.test(a)) return { verdict: 'satisfied', why: '实参现场排序（.sort(...)）' };
  const id = a.match(/^([A-Za-z_$][\w$]*)$/)?.[1];
  if (!id) return { verdict: 'unknown', why: `实参为表达式 ${a.slice(0, 40)}，无法静态判定` };
  // 变量：回看 40 行找"守卫/赋值来源"
  for (let i = callLine - 2; i >= Math.max(0, callLine - 42); i--) {
    const l = lines[i] ?? '';
    if (need === 'nonempty' && new RegExp(`if\\s*\\(\\s*!?\\s*${esc(id)}\\.length`).test(l)) {
      return { verdict: 'satisfied', why: `调用前有 ${id}.length 守卫（${i + 1} 行）` };
    }
    const asg = l.match(new RegExp(`(?:const|let|var)\\s+${esc(id)}\\s*=\\s*(.+)$`));
    if (!asg) continue;
    const v = asg[1]!.trim();
    if (need === 'sorted' && /\.sort\(/.test(v)) return { verdict: 'satisfied', why: `${id} 来自 .sort(...)（${i + 1} 行）` };
    if (need === 'nonempty') {
      const la = v.match(/^\[([\s\S]*)\]/);
      if (la) {
        return la[1]!.trim()
          ? { verdict: 'satisfied', why: `${id} = 非空数组字面量（${i + 1} 行）` }
          : { verdict: 'violated', why: `${id} = 空数组 []（${i + 1} 行）` };
      }
    }
    break;
  }
  return { verdict: 'unknown', why: `实参是变量 ${id}（静态看不到取值来源）` };
}

/**
 * 核验 A 的"调用方义务"：逐个调用点看实参。
 * 只认**单行调用**与**字面量/赋值/守卫**三种可判形态；其余一律 unknown（宁缺毋滥）。
 */
export function checkCallerContracts(db: SqliteDatabase, aEid: number, limit = 8): CallerCheck[] {
  const contracts = constraintsOn(db, aEid).filter((p) => p.contract === 'caller');
  if (!contracts.length) return [];
  const aName = (db.prepare('SELECT name FROM elements WHERE eid = ?').get(aEid) as { name: string } | undefined)?.name ?? '';
  const name = aName.includes('.') ? aName.split('.').pop()! : aName;
  if (!name) return [];
  // 契约原文里提到的参数名优先，否则用签名的第一个参数
  const sig = (db.prepare("SELECT json_extract(value,'$') v FROM element_fields WHERE eid = ? AND key = 'signature'").get(aEid) as
    | { v: string }
    | undefined)?.v;
  const params = (sig?.match(/\(([^)]*)\)/)?.[1] ?? '')
    .split(',')
    .map((x) => x.trim().split(/[:\s=?]/)[0])
    .filter(Boolean);
  const callers = db
    .prepare(
      `SELECT r.src AS eid, e.name FROM relations r JOIN elements e ON e.eid = r.src
       WHERE r.dst = ? AND r.kind IN ('calls','triggers') AND r.status = 'active' ORDER BY e.eid LIMIT 20`,
    )
    .all(aEid) as Array<{ eid: number; name: string }>;

  const out: CallerCheck[] = [];
  for (const c of contracts) {
    const need = needOf(c.statement);
    const mentioned = params.find((p) => p && c.statement.includes(p));
    const argIndex = mentioned ? Math.max(0, params.indexOf(mentioned)) : 0;
    for (const b of callers) {
      const f = elementFileOf(db, b.eid);
      if (!f) continue;
      const rx = new RegExp(`\\b${esc(name)}\\s*\\(`);
      const from = Math.max(0, f.start - 1);
      const to = Math.min(f.end, f.lines.length);
      const coverage = { tests: arrField(db, b.eid, 'tests'), asserted: arrField(db, b.eid, 'tests_assert') };
      for (let i = from; i < to; i++) {
        const line = f.lines[i] ?? '';
        const m = line.match(rx);
        if (!m || m.index == null) continue;
        const args = parseCallArgs(line, m.index + m[0].length - 1);
        if (!args) {
          out.push({
            onEid: b.eid,
            onName: b.name,
            onFile: field(db, b.eid, 'file') || null,
            at: i + 1,
            verdict: 'unknown',
            why: '调用跨行，静态不猜',
            coverage,
          });
          continue;
        }
        const arg = args[argIndex] ?? args[0] ?? '';
        const r = evalArg(f.lines, i + 1, arg, need);
        out.push({
          onEid: b.eid,
          onName: b.name,
          onFile: field(db, b.eid, 'file') || null,
          at: i + 1,
          verdict: r.verdict,
          why: r.why,
          coverage,
        });
        if (out.length >= limit) return out;
      }
    }
  }
  return out;
}
