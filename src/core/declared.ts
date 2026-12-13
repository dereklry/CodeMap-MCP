// codemap-shell v1 · models:auto · framework:161066a
/**
 * 声明式约束（P6）：AI 写代码时**自己知道**约束——当场声明，再让工具核对"抽取到没有"。
 *
 * 正向（P0–P5）是从代码里挖约束；这条是**反向**：
 *   1. `constraint_declare`：AI 把"我刚才在该处立的规矩"写进库（type=constraint, ref 带 `:declared:`）；
 *   2. `constraint_verify`：拿声明去比对**抽取结果**——
 *      ok       ＝同符号、同 kind、措辞对得上（抽取确实认出了这条）
 *      drift    ＝同 kind，但措辞对不上（可能抽取认成另一条，或注释改了）
 *      missing  ＝抽取里没有同类约束（代码没写／抽取没认出 → 二选一去改）
 *   3. 顺带列出"抽取到但没声明"的约束（undeclared），那是 AI 没意识到的规则。
 *
 * 声明是**意图**，不是抽取事实：全量抽取不会把 declared 标 missing（见 extract）。
 */

import { createHash } from 'node:crypto';
import type { SqliteDatabase } from '../store/sqlite.js';
import type { ElementService } from './elements.js';

export type DeclaredKind = 'ORDER' | 'BOUND' | 'GUARD' | 'VERSION' | 'IDEMPOTENT' | 'POLICY';

export interface DeclareResult {
  eid: number;
  ref: string;
  created: boolean;
}

export interface VerifyMatch {
  declaredEid: number;
  kind: string;
  statement: string;
  status: 'ok' | 'drift' | 'missing';
  matchedEid?: number;
  matchedStatement?: string;
  /** 措辞相似度（0–1，只用于解释） */
  score?: number;
}

export interface VerifyReport {
  symbol: { eid: number; name: string; file: string | null };
  matches: VerifyMatch[];
  /** 抽取到、但没有任何声明覆盖的约束 */
  undeclared: Array<{ eid: number; kind: string; statement: string; site: string }>;
}

const sha = (s: string): string => createHash('sha1').update(s).digest('hex').slice(0, 8);

function fieldOf(db: SqliteDatabase, eid: number, key: string): string {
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

/** 声明：幂等（同符号+kind+措辞 只建一次）。v3 增量：model/bind/sinks/assertion/status 全可选，老调用逐字不变 */
export function declareConstraint(
  svc: ElementService,
  db: SqliteDatabase,
  input: {
    eid: number;
    kind: DeclaredKind;
    statement: string;
    author?: 'agent' | 'human';
    /** v3：框架模型号 M01–M20（来自 @ctl 标注行或手填） */
    model?: string;
    bind?: string;
    sinks?: string;
    /** v3：断言落点（test/asserts/E-xxxx.mjs 或 文件:行） */
    assertion?: string;
    /** v3：candidate|active（import 缺省 candidate；不填则不写此字段） */
    status?: string;
  },
): DeclareResult | null {
  const sym = db.prepare('SELECT eid, name, ref FROM elements WHERE eid = ? AND deleted_at IS NULL').get(input.eid) as
    | { eid: number; name: string; ref: string | null }
    | undefined;
  if (!sym) return null;
  const project = (sym.ref ?? '').split(':')[0] || `E${sym.eid}`;
  const before = db.prepare('SELECT COUNT(*) c FROM elements').get() as { c: number };
  const slot = sha(`${input.kind}|${input.statement}|${sym.eid}`);
  const ref = `${project}:constraint:declared:${slot}`;
  const file = fieldOf(db, sym.eid, 'file');
  const line = fieldOf(db, sym.eid, 'line');
  const r = svc.upsert({
    type: 'constraint',
    ref,
    name: `${input.kind} · ${sym.name}（声明）`,
    summary: `声明：${input.statement}`,
    authorKind: input.author ?? 'agent',
    origin: 'human',
    fields: {
      kind: { value: input.kind },
      statement: { value: input.statement },
      site: { value: file ? `${file}:${line || 1}` : '' },
      symbol: { value: sym.name },
      symbol_eid: { value: sym.eid },
      declared: { value: true },
      confidence: { value: 'exact' },
      basis: { value: 'declared' },
      // v3 增量（可选字段；ref slot 不变，补断言＝改字段不是新建）
      ...(input.model ? { model: { value: input.model } } : {}),
      ...(input.bind ? { bind: { value: input.bind } } : {}),
      ...(input.sinks ? { sinks: { value: input.sinks } } : {}),
      ...(input.assertion ? { assertion: { value: input.assertion } } : {}),
      ...(input.status ? { status: { value: input.status } } : {}),
    },
  });
  if (!r.ok) return null;
  // @ctl M07 E-9175 边去重 · codemap shell why E-9175 @ctl-end
  if (r.data.eid && db.prepare('SELECT 1 FROM relations WHERE src = ? AND dst = ? AND kind = ?').get(r.data.eid, sym.eid, 'references')) {
    // 已连过
  } else {
    db.prepare(
      `INSERT OR IGNORE INTO relations (src, dst, kind, provenance, status, created_at) VALUES (?, ?, 'references', 'manual', 'active', ?)`,
    ).run(r.data.eid, sym.eid, new Date().toISOString());
  }
  const after = db.prepare('SELECT COUNT(*) c FROM elements').get() as { c: number };
  return { eid: r.data.eid, ref, created: after.c > before.c };
}

export interface RestateResult {
  ok: boolean;
  hint: string;
  eid?: number;
  ref?: string;
  oldRef?: string;
  /** 真的写了吗（正文没变＝false，幂等） */
  changed?: boolean;
}

/**
 * 改一条 declared 约束的**正文**，**E 号不变**（2026-10-27 用户问"约束条目变了会不会产生新的条目号"）。
 *
 * 病根：declare 的 ref＝`<项目>:constraint:declared:<sha1(kind|正文|符号)>`——**正文一变 slot 就变**，
 * 再 declare 会新建一条（新 E 号），而代码里注释的 ② 还指着旧那条 = 规矩和号码被绑死在措辞上。
 * 这里原地改：statement/summary 换新，ref 同步到新 slot（保持幂等：以后 declare 同措辞命中这一条，不再分叉）。
 * **不做合并**：新 slot 已被另一条占着时拒绝并指名，让人决定留哪条（悄悄合并＝静默丢一条规矩）。
 */
export function restateDeclaredConstraint(svc: ElementService, db: SqliteDatabase, eid: number, statement: string): RestateResult {
  const stmt = (statement ?? '').trim();
  if (stmt.length < 4) return { ok: false, hint: 'restate 必须给新正文（≥4 字）；空正文＝没有规矩可改' };
  const row = db.prepare('SELECT eid, ref, type FROM elements WHERE eid = ? AND deleted_at IS NULL').get(eid) as
    | { eid: number; ref: string | null; type: string }
    | undefined;
  if (!row) return { ok: false, hint: `E-${eid} 不存在（或已软删）` };
  if (row.type !== 'constraint') return { ok: false, hint: `E-${eid} 是 ${row.type}，不是约束` };
  if (!(row.ref ?? '').includes(':declared:')) {
    return { ok: false, hint: `E-${eid} 不是 declare 出来的约束（ref=${row.ref ?? '无'}）：L2 自动约束靠重抽、L1 事故走 bugfix_record，改正文各有各的通道` };
  }
  const status = fieldOf(db, eid, 'status');
  if (status === 'retired') return { ok: false, hint: `E-${eid} 已 retired（退场了）：要复活请显式改回 status=candidate，别用 restate 悄悄续命` };
  const kind = fieldOf(db, eid, 'kind');
  const symEid = Number(fieldOf(db, eid, 'symbol_eid')) || 0;
  if (!kind) return { ok: false, hint: `E-${eid} 缺 kind 字段（槽算不出来）：先 shell import 或重新 declare` };
  if (!symEid) return { ok: false, hint: `E-${eid} 缺 symbol_eid（定位不到符号）：先 shell import 或重新 declare` };
  const project = (row.ref ?? '').split(':')[0] || `E${eid}`;
  const slot = sha(`${kind}|${stmt}|${symEid}`);
  const newRef = `${project}:constraint:declared:${slot}`;
  const oldRef = row.ref ?? '';
  if (newRef === oldRef) return { ok: true, hint: `E-${eid} 正文没变（slot 相同），一个字段都没写`, eid, ref: newRef, oldRef, changed: false };
  const clash = db.prepare('SELECT eid FROM elements WHERE ref = ? AND eid != ? AND deleted_at IS NULL').get(newRef, eid) as
    | { eid: number }
    | undefined;
  if (clash) {
    return {
      ok: false,
      hint: `这段正文已经有一条 E-${clash.eid}（同 slot）：那条才是这次的规矩——把注释 ② 指向它，或先 constraints supersede 多余的；restate 不替你合并两条`,
    };
  }
  const r = svc.upsert({
    eid,
    authorKind: 'agent',
    origin: 'ai',
    summary: `声明：${stmt}`,
    fields: { statement: { value: stmt } },
  });
  if (!r.ok) return { ok: false, hint: `字段写入失败：${(r as { hint?: string }).hint ?? 'unknown'}` };
  // ref 是 upsert 不写的列（只在新建时落）→ 这里显式对齐，保证"以后 declare 同措辞命中这一条"
  db.prepare('UPDATE elements SET ref = ?, updated_at = ? WHERE eid = ?').run(newRef, new Date().toISOString(), eid);
  return { ok: true, hint: `E-${eid} 正文已改（**E 号不变**）；ref slot ${oldRef.split(':').pop() ?? '—'} → ${slot}；代码里注释的 ② 不用动`, eid, ref: newRef, oldRef, changed: true };
}

function tokens(s: string): Set<string> {
  const out = new Set<string>();
  const clean = s.replace(/^[^：]*：/, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  for (const w of clean.match(/[A-Za-z_][A-Za-z0-9_]{2,}/g) ?? []) out.add(w.toLowerCase());
  const cjk = clean.replace(/[^\u4e00-\u9fff]/g, '');
  for (let i = 0; i + 2 <= cjk.length; i++) out.add(cjk.slice(i, i + 2));
  return out;
}

/** 措辞相似度：包含关系直接 1，否则取交集/较小集合 */
function similarity(a: string, b: string): number {
  const na = a.replace(/^[^：]*：/, '').replace(/[\s*`]/g, '').toLowerCase();
  const nb = b.replace(/^[^：]*：/, '').replace(/[\s*`]/g, '').toLowerCase();
  if (!na || !nb) return 0;
  if (na.includes(nb) || nb.includes(na)) return 1;
  const ta = tokens(a);
  const tb = tokens(b);
  if (!ta.size || !tb.size) return 0;
  let hit = 0;
  for (const t of ta) if (tb.has(t)) hit++;
  return hit / Math.min(ta.size, tb.size);
}

function constraintsOn(db: SqliteDatabase, symEid: number): Array<{ eid: number; ref: string; kind: string; statement: string; site: string }> {
  const rows = db
    .prepare(
      `SELECT c.eid, c.ref,
              (SELECT json_extract(value,'$') FROM element_fields WHERE eid=c.eid AND key='kind') kind,
              (SELECT json_extract(value,'$') FROM element_fields WHERE eid=c.eid AND key='statement') statement,
              (SELECT json_extract(value,'$') FROM element_fields WHERE eid=c.eid AND key='site') site
       FROM relations r JOIN elements c ON c.eid = r.src AND c.type = 'constraint'
       WHERE r.dst = ? AND r.kind = 'references' AND c.deleted_at IS NULL AND c.state != 'missing'`,
    )
    .all(symEid) as Array<{ eid: number; ref: string; kind: string | null; statement: string | null; site: string | null }>;
  return rows.map((r) => ({ eid: r.eid, ref: r.ref ?? '', kind: r.kind ?? '', statement: r.statement ?? '', site: r.site ?? '' }));
}

/** 核验：声明 vs 抽取 */
export function verifyDeclared(db: SqliteDatabase, symEid: number): VerifyReport | null {
  const sym = db.prepare('SELECT eid, name FROM elements WHERE eid = ? AND deleted_at IS NULL').get(symEid) as
    | { eid: number; name: string }
    | undefined;
  if (!sym) return null;
  const all = constraintsOn(db, symEid);
  const declared = all.filter((c) => c.ref.includes(':declared:'));
  // L1 事故与 L2 推断候选是人工/推断事实，不是"抽取到但你没声明"——别混进 undeclared
  const extracted = all.filter((c) => !c.ref.includes(':declared:') && !c.ref.includes(':bugfix:') && !c.ref.includes(':infer:'));

  const usedExtracted = new Set<number>();
  const matches: VerifyMatch[] = declared.map((d) => {
    const sameKind = extracted.filter((e) => e.kind === d.kind);
    let best: { e: (typeof extracted)[number]; score: number } | null = null;
    for (const e of sameKind) {
      const score = similarity(d.statement, e.statement);
      if (!best || score > best.score) best = { e, score };
    }
    if (best && best.score >= 0.3) {
      usedExtracted.add(best.e.eid);
      return {
        declaredEid: d.eid,
        kind: d.kind,
        statement: d.statement,
        status: 'ok',
        matchedEid: best.e.eid,
        matchedStatement: best.e.statement,
        score: best.score,
      };
    }
    if (best) {
      usedExtracted.add(best.e.eid);
      return {
        declaredEid: d.eid,
        kind: d.kind,
        statement: d.statement,
        status: 'drift',
        matchedEid: best.e.eid,
        matchedStatement: best.e.statement,
        score: best.score,
      };
    }
    return { declaredEid: d.eid, kind: d.kind, statement: d.statement, status: 'missing' };
  });

  return {
    symbol: { eid: sym.eid, name: sym.name, file: fieldOf(db, sym.eid, 'file') || null },
    matches,
    undeclared: extracted
      .filter((e) => !usedExtracted.has(e.eid))
      .map((e) => ({ eid: e.eid, kind: e.kind, statement: e.statement, site: e.site })),
  };
}
