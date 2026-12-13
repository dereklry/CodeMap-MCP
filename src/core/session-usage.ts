/**
 * 证据采集：从 agent 会话日志采集「AI 有没有用 CodeMap 约束调查、查了什么、召回准不准」。
 *
 * 口径：
 *   - **只读**传入的会话日志目录（逐帧 jsonl.zstd），不写日志源；
 *   - 会话日志是**多帧串联**：逐帧解压后拼成 jsonl；
 *   - 只记结构化摘要，不落源码正文；
 *   - 召回准确＝「编辑的文件上已知约束」与「本会话 CodeMap 返回过的约束」的交集/差集。
 *
 * 这是证据采集，报告供优化用。
 */

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import type { SqliteDatabase } from '../store/sqlite.js';

const zstdDecompress = (zlib as any).zstdDecompressSync as ((b: Buffer) => Buffer) | undefined;
const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
const CODEMAP_RE = /^(?:mcp__codemap__|codemap_)/;
const INVESTIGATION = new Set([
  'mcp__codemap__element_get',
  'mcp__codemap__code_map',
  'mcp__codemap__chains',
  'mcp__codemap__impact',
  'mcp__codemap__constraints',
  'mcp__codemap__element_search',
  'mcp__codemap__constraint_verify',
]);
const KINDS = new Set([
  'FRAME', 'PRIORITY', 'GESTURE', 'STATE',
  'ORDER', 'BOUND', 'GUARD', 'VERSION', 'IDEMPOTENT', 'POLICY',
  'UNIQUE', 'EXCLUSIVE', 'FORMAT', 'LIFECYCLE', 'PLATFORM',
]);

export interface UsageConstraint {
  eid: number;
  kind: string;
  tier: 'L1' | 'L2';
}

export interface UsageCall {
  kind: 'call';
  sid: string;
  callId: string;
  ts: number;
  tool: string;
  args: Record<string, unknown>;
  ok: boolean;
  resultLen: number;
  head: string;
  l1: number;
  l2: number;
  zones: number;
  constraints: UsageConstraint[];
}

export interface UsageEdit {
  kind: 'edit';
  sid: string;
  callId: string;
  ts: number;
  tool: string;
  file: string;
  /** 只留前 2000 字：用来定位“这一段代码”，不落整份源码 */
  oldText?: string;
  newText?: string;
}

export interface UsageSession {
  kind: 'session';
  sid: string;
  cwd: string;
  createdAt: number;
  origin: string;
  agentPreset: string;
}

export type UsageRecord = UsageSession | UsageCall | UsageEdit;

export interface UsageRow {
  sid: string;
  cwd: string;
  createdAt: number;
  calls: number;
  tools: string[];
  kinds: string[];
  l1: number;
  edits: number;
  expected: number;
  hit: number;
  miss: number;
  noise: number;
  editHit: number;
  editExpected: number;
}

export type EditCategory = 'unneeded' | 'missed' | 'unrelated' | 'accurate' | 'partial' | 'wrong';

export interface EditDecision {
  sid: string;
  file: string;
  category: EditCategory;
  scope: 'symbol' | 'file';
  callsBefore: number;
  investigationBefore: number;
  tools: string[];
  expected: number;
  hit: number;
  miss: number;
  noise: number;
  surfaced: number[];
}

export interface UsageReport {
  sessions: number;
  sessionsWithEdits: number;
  sessionsWithCodeMap: number;
  calls: number;
  investigationCalls: number;
  byTool: Array<{ tool: string; n: number }>;
  byKind: Array<{ kind: string; n: number }>;
  edits: number;
  expected: number;
  hit: number;
  miss: number;
  noise: number;
  editHit: number;
  editExpected: number;
  recall: number | null;
  editRecall: number | null;
  noiseRate: number | null;
  categories: Record<EditCategory, number>;
  decisions: EditDecision[];
  rows: UsageRow[];
}

function firstFrameText(buf: Buffer): string {
  if (!zstdDecompress) return '';
  try {
    return zstdDecompress(buf).toString('utf8');
  } catch {
    return '';
  }
}

/** 多帧 zstd → 拼接文本；坏帧跳过，不让一个活动会话把整次采集弄崩。 */
export function decompressSession(buf: Buffer): string {
  if (!zstdDecompress) return '';
  let out = '';
  let pos = 0;
  while (pos < buf.length) {
    const start = buf.indexOf(MAGIC, pos);
    if (start < 0) break;
    const next = buf.indexOf(MAGIC, start + 4);
    let chunk: Buffer | null = null;
    for (const end of [next > 0 ? next : buf.length, buf.length]) {
      try {
        chunk = zstdDecompress(buf.subarray(start, end));
        break;
      } catch {
        /* 下一个边界 */
      }
    }
    if (chunk) out += chunk.toString('utf8');
    pos = start + 4;
  }
  return out;
}

function safeArgs(v: unknown): Record<string, unknown> {
  if (v && typeof v === 'object' && !Array.isArray(v)) return v as Record<string, unknown>;
  if (typeof v === 'string') {
    try {
      const x = JSON.parse(v);
      return x && typeof x === 'object' ? (x as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  }
  return {};
}

function textOf(content: unknown): string {
  if (!Array.isArray(content)) return '';
  return content
    .map((b: any) => (b && b.type === 'text' && typeof b.text === 'string' ? b.text : ''))
    .filter(Boolean)
    .join('\n')
    .trim();
}

/** 从工具结果里抽约束行：一行内出现 E-号 + kind 就算；含 L1/事故 记 L1。 */
export function parseConstraints(text: string): UsageConstraint[] {
  const found = new Map<number, UsageConstraint>();
  for (const line of String(text || '').split(/\r?\n/)) {
    const eids = [...line.matchAll(/E-(\d+)/g)];
    if (!eids.length) continue;
    const km = line.match(/\b(FRAME|PRIORITY|GESTURE|STATE|ORDER|BOUND|GUARD|VERSION|IDEMPOTENT|POLICY|UNIQUE|EXCLUSIVE|FORMAT|LIFECYCLE|PLATFORM)\b/);
    const hasTier = /\bL1\b|\bL2\b|事故|约束/.test(line);
    if (!km && !hasTier) continue;
    // 元素卡里的符号行（E-2280 code_symbol …）不是约束，别混进召回。
    if (/\bcode_symbol\b|\bcode_module\b|\bproject\b/.test(line)) continue;
    const kind = km && KINDS.has(km[1]!) ? km[1]! : '';
    const tier: 'L1' | 'L2' = /\bL1\b|事故/.test(line) ? 'L1' : 'L2';
    for (const m of eids) {
      const eid = Number(m[1]);
      if (!Number.isFinite(eid)) continue;
      const cur = found.get(eid);
      if (!cur || (tier === 'L1' && cur.tier !== 'L1')) found.set(eid, { eid, kind, tier });
    }
  }
  return [...found.values()];
}

function zonesOf(text: string): number {
  return new Set([...String(text || '').matchAll(/\bM(\d{2})\b/g)].map((m) => m[1]!)).size;
}

function fileOf(args: Record<string, unknown>): string {
  const v = args.file_path ?? args.path ?? args.file ?? '';
  return typeof v === 'string' ? v.replace(/\\/g, '/') : '';
}

function relFile(file: string, projectRoot: string): string {
  const f = file.replace(/\\/g, '/');
  const r = projectRoot.replace(/\\/g, '/').replace(/\/$/, '');
  return f.toLowerCase().startsWith(r.toLowerCase() + '/') ? f.slice(r.length + 1) : f;
}

/** 解析一个会话的 jsonl → 会话/调用/编辑记录（同一 callId 的结果合到调用上）。 */
export function parseSession(text: string): UsageRecord[] {
  const sessions: UsageSession[] = [];
  const calls = new Map<string, { callId: string; ts: number; tool: string; args: Record<string, unknown> }>();
  const results = new Map<string, { text: string; isError: boolean }>();

  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let o: any;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    if (!o || typeof o !== 'object') continue;
    if (o.type === 'session') {
      const sid = String(o.id || '');
      if (!sid) continue;
      sessions.push({
        kind: 'session', sid,
        cwd: String(o.cwd || '').replace(/\\/g, '/'),
        createdAt: Number(o.createdAt || 0) || 0,
        origin: String(o.origin || ''),
        agentPreset: String(o.agentPreset || ''),
      });
      continue;
    }
    if (o.type === 'assistant/message') {
      const content = o.data?.message?.content;
      if (!Array.isArray(content)) continue;
      for (const b of content) {
        if (!b || b.type !== 'tool-call' || !b.id) continue;
        calls.set(String(b.id), {
          callId: String(b.id),
          ts: Number(o.time || 0) || 0,
          tool: String(b.name || ''),
          args: safeArgs(b.arguments),
        });
      }
      continue;
    }
    if (o.type === 'tool/result') {
      const id = String(o.data?.message?.toolCallId || '');
      if (!id) continue;
      results.set(id, { text: textOf(o.data?.message?.content), isError: Boolean(o.data?.message?.isError) });
    }
  }

  const sid = sessions[0]?.sid || 'nosession';
  const out: UsageRecord[] = [...sessions];
  for (const c of calls.values()) {
    const r = results.get(c.callId);
    if (CODEMAP_RE.test(c.tool)) {
      const cons = parseConstraints(r?.text || '');
      out.push({
        kind: 'call', sid, callId: c.callId, ts: c.ts,
        tool: c.tool, args: c.args, ok: !r?.isError, resultLen: (r?.text || '').length,
        head: (r?.text || '').slice(0, 240), l1: cons.filter((x) => x.tier === 'L1').length,
        l2: cons.filter((x) => x.tier === 'L2').length, zones: zonesOf(r?.text || ''), constraints: cons,
      });
    } else if (c.tool === 'edit' || c.tool === 'write') {
      const file = fileOf(c.args);
      if (file) {
        const oldText = String(c.args.old_string ?? c.args.old_str ?? '').slice(0, 2000);
        const newText = String(c.args.new_string ?? c.args.new_str ?? c.args.content ?? '').slice(0, 2000);
        out.push({
          kind: 'edit', sid, callId: c.callId, ts: c.ts, tool: c.tool, file,
          ...(oldText ? { oldText } : {}),
          ...(newText ? { newText } : {}),
        });
      }
    }
  }
  return out;
}

/** 扫描 sessions 根：只读；按 cwd 前缀过滤；按 mtime 限天数。 */
export function collectUsage(sessionsRoot: string, opts: { cwdPrefix?: string; days?: number; projectRoot?: string } = {}): UsageRecord[] {
  const days = opts.days ?? 30;
  const cutoff = Date.now() - days * 86400_000;
  const prefix = (opts.cwdPrefix || '').replace(/\\/g, '/').replace(/\/$/, '').toLowerCase();
  const out: UsageRecord[] = [];
  const walk = (dir: string): void => {
    let ents: fs.Dirent[];
    try {
      ents = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of ents) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/^session\.v[34]\.jsonl\.zstd$/.test(e.name)) {
        try {
          if (fs.statSync(p).mtimeMs < cutoff) continue;
          const buf = fs.readFileSync(p);
          const head = firstFrameText(buf);
          if (!head) continue;
          let s: any = null;
          for (const line of head.split(/\r?\n/)) {
            try {
              const o = JSON.parse(line);
              if (o.type === 'session') { s = o; break; }
            } catch { /* 下一行 */ }
          }
          if (!s) continue;
          const cwd = String(s.cwd || '').replace(/\\/g, '/');
          if (prefix && !cwd.toLowerCase().startsWith(prefix)) continue;
          const text = decompressSession(buf);
          const recs = parseSession(text);
          // 统一 relative file（若给了 projectRoot）
          if (opts.projectRoot) {
            for (const r of recs) if (r.kind === 'edit') r.file = relFile(r.file, opts.projectRoot);
          }
          out.push(...recs);
        } catch {
          /* 活动文件/坏帧：跳过 */
        }
      }
    }
  };
  walk(sessionsRoot);
  return out;
}

export function writeUsageLedger(root: string, records: UsageRecord[]): string {
  const file = path.join(root, '.codemap', 'usage.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const seen = new Set<string>();
  const lines: string[] = [];
  const at = (r: UsageRecord): number => (r.kind === 'session' ? r.createdAt : r.ts);
  for (const r of records.slice().sort((a, b) => at(a) - at(b))) {
    const key = r.kind === 'session' ? `s|${r.sid}` : `${r.kind}|${r.sid}|${r.callId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    lines.push(JSON.stringify(r));
  }
  fs.writeFileSync(file, lines.join('\n') + (lines.length ? '\n' : ''), 'utf8');
  return file;
}

function readLedger(root: string): UsageRecord[] {
  const file = path.join(root, '.codemap', 'usage.jsonl');
  try {
    return fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l) as UsageRecord);
  } catch {
    return [];
  }
}

export function isCodeFile(file: string): boolean {
  return /\.(?:ts|tsx|js|jsx|mjs|cjs|py|html|css|sql)$/i.test(file.replace(/\\/g, '/').split('/').pop() || '');
}

function constraintsOnFile(db: SqliteDatabase, file: string): Set<number> {
  const out = new Set<number>();
  const norm = file.replace(/\\/g, '/').replace(/^\.\//, '');
  const rows = db
    .prepare(
      `SELECT e.eid,
              (SELECT json_extract(value,'$') FROM element_fields WHERE eid=e.eid AND key='site') site
       FROM elements e WHERE e.type='constraint' AND e.deleted_at IS NULL`,
    )
    .all() as Array<{ eid: number; site: string | null }>;
  for (const r of rows) {
    const raw = String(r.site || '').replace(/\\/g, '/');
    if (!raw) continue;
    const site = raw.replace(/:\d+$/, '');
    if (
      site === norm ||
      norm.endsWith('/' + site) ||
      site.endsWith('/' + norm) ||
      norm.includes('/' + site + '/') ||
      site.includes('/' + norm + '/')
    ) {
      out.add(r.eid);
    }
  }
  return out;
}

function constraintsOnSymbol(db: SqliteDatabase, symbolEid: number): Set<number> {
  const rows = db
    .prepare(
      `SELECT e.eid FROM elements e
       WHERE e.type='constraint' AND e.deleted_at IS NULL
         AND (
           EXISTS (SELECT 1 FROM element_fields f WHERE f.eid=e.eid AND f.key='symbol_eid' AND json_extract(f.value,'$')=?)
           OR EXISTS (SELECT 1 FROM relations r WHERE r.src=e.eid AND r.dst=? AND r.kind='references')
         )`,
    )
    .all(symbolEid, symbolEid) as Array<{ eid: number }>;
  return new Set(rows.map((r) => r.eid));
}

interface SymInfo { eid: number; name: string; file: string | null }

/** 用 edit 的 old_string 在当前文件里定位到符号；定不到就回退到文件级。 */
function symbolAtEdit(db: SqliteDatabase, root: string, edit: UsageEdit): SymInfo | null {
  if (edit.tool !== 'edit' || !edit.oldText || edit.oldText.length < 8) return null;
  const abs = path.isAbsolute(edit.file) ? edit.file : path.join(root, edit.file);
  let content = '';
  try {
    content = fs.readFileSync(abs, 'utf8');
  } catch {
    return null;
  }
  const idx = content.indexOf(edit.oldText);
  if (idx < 0) return null;
  const line = content.slice(0, idx).split('\n').length;
  const rows = db
    .prepare(
      `SELECT e.eid, e.name,
              (SELECT json_extract(value,'$') FROM element_fields WHERE eid=e.eid AND key='file') file,
              (SELECT json_extract(value,'$') FROM element_fields WHERE eid=e.eid AND key='line') line,
              (SELECT json_extract(value,'$') FROM element_fields WHERE eid=e.eid AND key='end_line') end_line
       FROM elements e WHERE e.type='code_symbol' AND e.deleted_at IS NULL AND e.state != 'missing'`,
    )
    .all() as Array<{ eid: number; name: string; file: string | null; line: number | string | null; end_line: number | string | null }>;
  const norm = edit.file.replace(/\\/g, '/');
  let best: { eid: number; name: string; file: string | null; span: number } | null = null;
  for (const r of rows) {
    const f = String(r.file || '').replace(/\\/g, '/');
    if (!(f === norm || norm.endsWith('/' + f) || f.endsWith('/' + norm))) continue;
    const a = Number(r.line);
    const b = Number(r.end_line);
    if (!Number.isFinite(a) || !Number.isFinite(b)) continue;
    if (line < a || line > b) continue;
    const span = b - a;
    if (!best || span < best.span) best = { eid: r.eid, name: r.name, file: r.file, span };
  }
  return best ? { eid: best.eid, name: best.name, file: best.file } : null;
}

/** 这次调用是不是指向“这一段代码/这个文件”（用 eid 或 query 判）。 */
function callTargetsEdit(c: UsageCall, edit: UsageEdit, sym: SymInfo | null, fileByEid: Map<number, string>): boolean {
  const rawEid = c.args.eid ?? c.args.symbol_eid;
  const eid = rawEid == null ? NaN : Number(String(rawEid).replace(/^E-?/i, ''));
  if (Number.isFinite(eid)) {
    if (sym && eid === sym.eid) return true;
    const f = fileByEid.get(eid);
    if (f && f.replace(/\\/g, '/') === edit.file.replace(/\\/g, '/')) return true;
  }
  const q = String(c.args.query ?? '').toLowerCase();
  if (!q) return false;
  const base = edit.file.split('/').pop()!.toLowerCase();
  const stem = base.replace(/\.[^.]+$/, '');
  return q.includes(base) || q.includes(stem) || Boolean(sym && q.includes(sym.name.toLowerCase()));
}

export function reportUsage(db: SqliteDatabase, root: string, opts: { all?: boolean } = {}): UsageReport {
  const recs = readLedger(root);
  const allSessions = recs.filter((r): r is UsageSession => r.kind === 'session');
  const allCalls = recs.filter((r): r is UsageCall => r.kind === 'call');
  const allEdits = recs.filter((r): r is UsageEdit => r.kind === 'edit' && isCodeFile(r.file));
  const rootNorm = root.replace(/\\/g, '/').replace(/\/$/, '').toLowerCase();
  const isProjectEdit = (e: UsageEdit): boolean => !path.isAbsolute(e.file) && !e.file.startsWith('../');
  const isProjectSession = (s: UsageSession): boolean => {
    const cwd = s.cwd.replace(/\\/g, '/').toLowerCase();
    return cwd === rootNorm || cwd.startsWith(rootNorm + '/') || allEdits.some((e) => e.sid === s.sid && isProjectEdit(e));
  };
  const sessions = opts.all ? allSessions : allSessions.filter(isProjectSession);
  const sids = new Set(sessions.map((s) => s.sid));
  const calls = allCalls.filter((c) => sids.has(c.sid));
  const edits = allEdits.filter((e) => sids.has(e.sid));
  const constraintEids = new Set<number>(
    (db.prepare("SELECT eid FROM elements WHERE type='constraint' AND deleted_at IS NULL").all() as Array<{ eid: number }>).map((r) => r.eid),
  );
  const fileByEid = new Map<number, string>();
  for (const r of db
    .prepare(
      `SELECT e.eid, (SELECT json_extract(value,'$') FROM element_fields WHERE eid=e.eid AND key='file') file
       FROM elements e WHERE e.type='code_symbol' AND e.deleted_at IS NULL`,
    )
    .all() as Array<{ eid: number; file: string | null }>) {
    if (r.file) fileByEid.set(r.eid, String(r.file));
  }

  const byTool = new Map<string, number>();
  const byKind = new Map<string, number>();
  for (const c of calls) {
    byTool.set(c.tool, (byTool.get(c.tool) || 0) + 1);
    for (const x of c.constraints) if (x.kind && constraintEids.has(x.eid)) byKind.set(x.kind, (byKind.get(x.kind) || 0) + 1);
  }

  const expectedCache = new Map<string, { eids: Set<number>; scope: 'symbol' | 'file' }>();
  const expectedOn = (e: UsageEdit, sym: SymInfo | null): { eids: Set<number>; scope: 'symbol' | 'file' } => {
    const key = `${e.file}|${sym?.eid ?? 'file'}`;
    let cur = expectedCache.get(key);
    if (!cur) {
      cur = { eids: sym ? constraintsOnSymbol(db, sym.eid) : constraintsOnFile(db, e.file), scope: sym ? 'symbol' : 'file' };
      expectedCache.set(key, cur);
    }
    return cur;
  };

  const categories: Record<EditCategory, number> = { unneeded: 0, missed: 0, unrelated: 0, accurate: 0, partial: 0, wrong: 0 };
  const decisions: EditDecision[] = [];
  let expected = 0, hit = 0, miss = 0, noise = 0;
  for (const e of edits.slice().sort((a, b) => a.ts - b.ts)) {
    const sc = calls.filter((c) => c.sid === e.sid && c.ts <= e.ts).sort((a, b) => a.ts - b.ts);
    const sym = symbolAtEdit(db, root, e);
    const targeted = sc.filter((c) => callTargetsEdit(c, e, sym, fileByEid));
    const investigationBefore = targeted.length;
    const surfacedSet = new Set<number>();
    for (const c of targeted) for (const x of c.constraints) if (constraintEids.has(x.eid)) surfacedSet.add(x.eid);
    const { eids: exp, scope } = expectedOn(e, sym);
    const h = new Set([...exp].filter((eid) => surfacedSet.has(eid)));
    const m = new Set([...exp].filter((eid) => !surfacedSet.has(eid)));
    const n = new Set([...surfacedSet].filter((eid) => !exp.has(eid)));
    const category: EditCategory =
      exp.size === 0
        ? 'unneeded'
        : sc.length === 0
          ? 'missed'
          : investigationBefore === 0
            ? 'unrelated'
            : h.size === 0
              ? 'wrong'
              : m.size === 0
                ? 'accurate'
                : 'partial';
    categories[category]++;
    expected += exp.size; hit += h.size; miss += m.size; noise += n.size;
    decisions.push({
      sid: e.sid, file: e.file, category, scope,
      callsBefore: sc.length, investigationBefore,
      tools: [...new Set(sc.map((c) => c.tool))],
      expected: exp.size, hit: h.size, miss: m.size, noise: n.size,
      surfaced: [...surfacedSet].slice(0, 20),
    });
  }

  const rows: UsageRow[] = [];
  for (const s of sessions) {
    const sc = calls.filter((c) => c.sid === s.sid);
    const se = decisions.filter((d) => d.sid === s.sid);
    rows.push({
      sid: s.sid, cwd: s.cwd, createdAt: s.createdAt,
      calls: sc.length,
      tools: [...new Set(sc.map((c) => c.tool))],
      kinds: [...new Set(sc.flatMap((c) => c.constraints.filter((x) => constraintEids.has(x.eid)).map((x) => x.kind)).filter(Boolean))],
      l1: sc.reduce((a, c) => a + c.l1, 0),
      edits: se.length,
      expected: se.reduce((a, d) => a + d.expected, 0),
      hit: se.reduce((a, d) => a + d.hit, 0),
      miss: se.reduce((a, d) => a + d.miss, 0),
      noise: se.reduce((a, d) => a + d.noise, 0),
      editHit: se.filter((d) => d.hit > 0).length,
      editExpected: se.filter((d) => d.expected > 0).length,
    });
  }
  const editHit = decisions.filter((d) => d.hit > 0).length;
  const editExpected = decisions.filter((d) => d.expected > 0).length;
  const recall = expected ? hit / expected : null;
  const editRecall = editExpected ? editHit / editExpected : null;
  const noiseRate = hit + noise ? noise / (hit + noise) : null;
  return {
    sessions: sessions.length,
    sessionsWithEdits: rows.filter((r) => r.edits > 0).length,
    sessionsWithCodeMap: rows.filter((r) => r.calls > 0).length,
    calls: calls.length,
    investigationCalls: calls.filter((c) => INVESTIGATION.has(c.tool)).length,
    byTool: [...byTool.entries()].map(([tool, n]) => ({ tool, n })).sort((a, b) => b.n - a.n),
    byKind: [...byKind.entries()].map(([kind, n]) => ({ kind, n })).sort((a, b) => b.n - a.n),
    edits: decisions.length,
    expected, hit, miss, noise, editHit, editExpected, recall, editRecall, noiseRate, categories, decisions, rows,
  };
}

export function renderUsageReport(r: UsageReport): string {
  const pct = (x: number | null): string => (x == null ? 'n/a' : `${(x * 100).toFixed(0)}%`);
  const total = r.decisions.length;
  const c = r.categories;
  const lines = [
    `usage · 会话 ${r.sessions} · 有编辑 ${r.sessionsWithEdits} · 用过 CodeMap ${r.sessionsWithCodeMap} · 调用 ${r.calls}（约束调查 ${r.investigationCalls}）`,
    `编辑判定 ${total} 次：无需调用 ${c.unneeded}（${pct(c.unneeded / Math.max(1, total))}）· 该调没调 ${c.missed} · 调了非约束 ${c.unrelated} · 准确 ${c.accurate} · 部分 ${c.partial} · 不准 ${c.wrong}`,
    `文件级召回 ${pct(r.editRecall)}（${r.editHit}/${r.editExpected}）· 约束级 ${pct(r.recall)}（${r.hit}/${r.expected}）· 噪声 ${pct(r.noiseRate)}（${r.noise}）`,
    `工具 ${r.byTool.map((x) => `${x.tool.replace('mcp__codemap__', '')} ${x.n}`).join(' · ') || '无'}`,
    `类型 ${r.byKind.map((x) => `${x.kind} ${x.n}`).join(' · ') || '无'}`,
  ];
  for (const row of r.rows.filter((x) => x.calls || x.edits).slice(0, 12)) {
    lines.push(`  ${row.sid.slice(0, 12)} · 调用 ${row.calls} · 编辑 ${row.edits} · 召回 ${row.hit}/${row.expected} · 噪声 ${row.noise} · L1 ${row.l1}`);
  }
  if (r.rows.length > 12) lines.push(`…另 ${r.rows.length - 12} 个会话`);
  const shown = r.decisions.filter((d) => d.category !== 'unneeded').slice(-8);
  if (shown.length) {
    lines.push('最近非“无需调用”编辑：');
    for (const d of shown) {
      lines.push(`  [${d.category}] ${d.file} · ${d.scope} · calls ${d.callsBefore}/调查 ${d.investigationBefore} · 期望 ${d.expected}/命中 ${d.hit}/噪声 ${d.noise} · ${d.tools.map((t) => t.replace('mcp__codemap__', '')).join(',')}`);
    }
  }
  return lines.join('\n');
}
