/**
 * L1 事故约束（2026-10-24）：把**真实 bug 修复**记成最高级约束。
 *
 * 用户口径：
 *   开发过程中遇到的 bug 修改＝最高级别（约束条件）——提醒后面再改这段代码的 AI：
 *   当时坏在哪、修法是什么、这次改动必须守住什么范围。其他自动分析出来的是二级建议。
 *
 * 与 constraint_declare 的分工：
 *   - declare：AI 写代码时**自己声明**的意图，用 verify 看抽取认不认；
 *   - bugfix：已经发生的**事故**，带 commit/repro/test 证据，不需要抽取认领。
 *
 * 两条硬规矩：
 *   1. 必须带证据（commit 或 repro/test 至少一个），否则不允许升 L1；
 *   2. 全量抽取不得把它标 missing（历史事实不因代码重构消失）。
 */

import { createHash } from 'node:crypto';
import type { SqliteDatabase } from '../store/sqlite.js';
import { ElementService, type Result } from './elements.js';
import { ALL_CONSTRAINT_KINDS, constraintLabel } from '../code/constraint-scan.js';

export type BugfixKind = (typeof ALL_CONSTRAINT_KINDS)[number];

export interface BugfixSite {
  eid?: number;
  ref?: string;
  /** 相对项目根的路径（如 web2d/index.html） */
  file?: string;
  /** 符号名（如 freezeLayout） */
  symbol?: string;
}

export interface BugfixInput {
  symptom: string;
  statement: string;
  kind?: string;
  commit?: string;
  fix?: string;
  repro?: string;
  test?: string;
  /** 改这段代码时具体要守的顺序/范围/互斥；一句或一段都行 */
  attention?: string;
  protects?: string;
  /** E-号 / ref / 'file#symbol' / {eid,ref,file,symbol} */
  sites: Array<BugfixSite | number | string>;
  author?: 'agent' | 'human';
}

export interface ResolvedSite {
  eid: number;
  name: string;
  file: string | null;
  line: number | null;
  projectId: number | null;
  ref: string | null;
}

export interface BugfixResult {
  eid: number;
  ref: string;
  created: boolean;
  tier: 'bugfix';
  sites: ResolvedSite[];
}

export interface BugfixHint {
  eid: number;
  kind: string;
  statement: string;
  symptom: string;
  commit: string;
  site: string;
}

const sha = (s: string): string => createHash('sha1').update(s).digest('hex').slice(0, 10);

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

function rowByEid(db: SqliteDatabase, eid: number): ResolvedSite | null {
  const r = db
    .prepare('SELECT eid, name, type, ref, project_id FROM elements WHERE eid = ? AND deleted_at IS NULL')
    .get(eid) as { eid: number; name: string; type: string; ref: string | null; project_id: number | null } | undefined;
  if (!r || r.type !== 'code_symbol') return null;
  const file = field(db, eid, 'file') || null;
  const lineRaw = field(db, eid, 'line');
  return { eid: r.eid, name: r.name, file, line: lineRaw ? Number(lineRaw) : null, projectId: r.project_id, ref: r.ref };
}

function rowByFileSymbol(db: SqliteDatabase, file: string, symbol: string): ResolvedSite | null {
  const want = file.replace(/\\/g, '/').replace(/^\.\//, '');
  const rows = db
    .prepare(
      `SELECT e.eid, e.name, e.type, e.ref, e.project_id,
              (SELECT json_extract(value,'$') FROM element_fields WHERE eid=e.eid AND key='file') file,
              (SELECT json_extract(value,'$') FROM element_fields WHERE eid=e.eid AND key='line') line
       FROM elements e
       WHERE e.type = 'code_symbol' AND e.deleted_at IS NULL AND e.name = ?`,
    )
    .all(symbol) as Array<{
    eid: number;
    name: string;
    type: string;
    ref: string | null;
    project_id: number | null;
    file: string | null;
    line: number | string | null;
  }>;
  for (const r of rows) {
    const f = (r.file ?? '').replace(/\\/g, '/').replace(/^\.\//, '');
    if (f === want || f.endsWith('/' + want) || want.endsWith('/' + f)) {
      return { eid: r.eid, name: r.name, file: f, line: r.line != null ? Number(r.line) : null, projectId: r.project_id, ref: r.ref };
    }
  }
  return null;
}

function resolveSite(db: SqliteDatabase, svc: ElementService, s: BugfixSite | number | string): ResolvedSite | null {
  if (typeof s === 'number') return rowByEid(db, s);
  if (typeof s === 'string') {
    const txt = s.trim();
    if (/^E-?\d+$/i.test(txt)) return rowByEid(db, Number(txt.replace(/^E-?/i, '')));
    if (txt.includes('#')) {
      const [file, symbol] = txt.split('#');
      if (file && symbol) return rowByFileSymbol(db, file, symbol);
    }
    const r = svc.get(txt, false);
    if (r.ok) return rowByEid(db, r.data.eid);
    return null;
  }
  if (s.eid != null) return rowByEid(db, s.eid);
  if (s.ref) {
    const r = svc.get(s.ref, false);
    if (r.ok) return rowByEid(db, r.data.eid);
  }
  if (s.file && s.symbol) return rowByFileSymbol(db, s.file, s.symbol);
  return null;
}

function evidenceOk(input: BugfixInput): boolean {
  return [input.commit, input.repro, input.test].some((x) => !!x && String(x).trim().length > 0);
}

/**
 * 记录一条 L1 事故约束。
 * 幂等：同 kind+statement+commit+sites 只建一次；重复调用回同一个 E 号。
 */
export function recordBugfix(
  svc: ElementService,
  db: SqliteDatabase,
  input: BugfixInput,
): Result<BugfixResult> {
  const symptom = String(input.symptom ?? '').trim();
  const statement = String(input.statement ?? '').trim();
  if (symptom.length < 4) return { ok: false, reason: 'missing_symptom', hint: '写清当时坏成什么样（如"拖动后旧位置留一张卡（残影）"）。' };
  if (statement.length < 4) return { ok: false, reason: 'missing_statement', hint: '写清这条约束——后面改这段代码必须守住什么。' };
  if (!evidenceOk(input)) {
    return {
      ok: false,
      reason: 'evidence_required',
      hint: 'L1 是最高级：至少给一个证据（commit / repro / test）。只凭"我觉得"的规则走 constraint_declare（L2）。',
    };
  }
  const sites: ResolvedSite[] = [];
  const unresolved: string[] = [];
  for (const s of input.sites ?? []) {
    const r = resolveSite(db, svc, s);
    if (r) sites.push(r);
    else unresolved.push(typeof s === 'string' ? s : typeof s === 'number' ? `E-${s}` : JSON.stringify(s));
  }
  if (!sites.length) {
    return {
      ok: false,
      reason: 'no_valid_site',
      hint: `没解析到代码符号：${unresolved.join(', ') || '（空）'}。给 E-号、ref 或 file#symbol（例：web2d/index.html#freezeLayout）。`,
    };
  }
  const projects = [...new Set(sites.map((s) => (s.ref ?? '').split(':')[0] || `E${s.eid}`))];
  if (projects.length > 1) {
    return { ok: false, reason: 'mixed_projects', hint: `一条事故约束只能落在一个项目里；现在跨了：${projects.join(', ')}。` };
  }
  const project = projects[0];
  const kind = String(input.kind ?? 'POLICY').trim().toUpperCase();
  if (!(ALL_CONSTRAINT_KINDS as readonly string[]).includes(kind)) {
    return {
      ok: false,
      reason: 'unknown_kind',
      hint: `kind 只能是 ${ALL_CONSTRAINT_KINDS.join('/')}；L1 推荐 FRAME/PRIORITY/GESTURE/STATE。`,
    };
  }
  const siteKey = sites.map((s) => s.ref ?? `E${s.eid}`).sort().join(',');
  const ref = `${project}:constraint:bugfix:${sha(`${kind}|${statement}|${input.commit ?? ''}|${siteKey}`)}`;
  const first = sites[0]!;
  const siteText = first.file ? `${first.file}${first.line ? ':' + first.line : ''}` : first.ref ?? `E-${first.eid}`;
  const fields: Record<string, { value: unknown; evidence?: unknown[] }> = {
    kind: { value: kind },
    statement: { value: statement },
    site: { value: siteText, evidence: first.file ? [{ kind: 'file', path: first.file, lines: first.line ? String(first.line) : undefined }] : [] },
    tier: { value: 'bugfix' },
    confidence: { value: 'exact' },
    basis: { value: 'bugfix' },
    verification: { value: 'bugfix' },
    symptom: { value: symptom },
    symbol: { value: first.name },
    symbol_eid: { value: first.eid },
  };
  if (input.attention) fields.attention = { value: input.attention.trim() };
  if (input.commit) fields.commit = { value: input.commit.trim() };
  if (input.fix) fields.fix = { value: input.fix.trim() };
  if (input.repro) fields.repro = { value: input.repro.trim() };
  if (input.test) fields.test = { value: input.test.trim() };
  if (input.protects) fields.protects = { value: input.protects.trim() };

  const before = (db.prepare('SELECT COUNT(*) c FROM elements').get() as { c: number }).c;
  const r = svc.upsert({
    type: 'constraint',
    ref,
    name: `${kind} · ${first.name}（事故）`,
    summary: `事故：${symptom} — ${statement}`,
    authorKind: input.author ?? 'agent',
    origin: 'human',
    protectHuman: true,
    fields,
  });
  if (!r.ok) return r;
  const after = (db.prepare('SELECT COUNT(*) c FROM elements').get() as { c: number }).c;
  const eid = r.data.eid;
  // 挂项目：与抽取约束同口径；否则 code_map / 项目过滤看不到它
  if (first.projectId != null) db.prepare('UPDATE elements SET project_id = ? WHERE eid = ?').run(first.projectId, eid);
  const at = new Date().toISOString();
  for (const s of sites) {
    db.prepare(
      `INSERT OR IGNORE INTO relations (src, dst, kind, provenance, status, created_at) VALUES (?, ?, 'references', 'manual', 'active', ?)`,
    ).run(eid, s.eid, at);
  }
  return { ok: true, data: { eid, ref, created: after > before, tier: 'bugfix', sites } };
}

/**
 * 给 code_map 用：批量取某批符号上的 L1 约束（只读、最多 200 条）。
 * 只回 bugfix；自动建议不进 code_map（避免把"找代码"变成"读规则清单"）。
 */
export function bugfixHintsFor(db: SqliteDatabase, eids: number[]): Map<number, BugfixHint[]> {
  const out = new Map<number, BugfixHint[]>();
  const uniq = [...new Set(eids.filter((x) => Number.isFinite(x)))];
  if (!uniq.length) return out;
  const ph = uniq.map(() => '?').join(',');
  const rows = db
    .prepare(
      `SELECT r.dst, c.eid,
              (SELECT json_extract(value,'$') FROM element_fields WHERE eid=c.eid AND key='kind') kind,
              (SELECT json_extract(value,'$') FROM element_fields WHERE eid=c.eid AND key='statement') statement,
              (SELECT json_extract(value,'$') FROM element_fields WHERE eid=c.eid AND key='symptom') symptom,
              (SELECT json_extract(value,'$') FROM element_fields WHERE eid=c.eid AND key='commit') commit_hash,
              (SELECT json_extract(value,'$') FROM element_fields WHERE eid=c.eid AND key='site') site
       FROM relations r JOIN elements c ON c.eid = r.src AND c.type = 'constraint' AND c.state != 'missing'
       WHERE r.kind = 'references' AND c.deleted_at IS NULL
         AND r.dst IN (${ph})
         AND (SELECT json_extract(value,'$') FROM element_fields WHERE eid=c.eid AND key='tier') = 'bugfix'
       ORDER BY r.dst, c.eid LIMIT 200`,
    )
    .all(...uniq) as Array<{
    dst: number;
    eid: number;
    kind: string | null;
    statement: string | null;
    symptom: string | null;
    commit_hash: string | null;
    site: string | null;
  }>;
  for (const r of rows) {
    if (!out.has(r.dst)) out.set(r.dst, []);
    const arr = out.get(r.dst)!;
    if (arr.length >= 2) continue;
    arr.push({
      eid: r.eid,
      kind: r.kind ?? '',
      statement: r.statement ?? '',
      symptom: r.symptom ?? '',
      commit: r.commit_hash ?? '',
      site: r.site ?? '',
    });
  }
  return out;
}

/** 列出某项目（或全部）的 L1 事故约束（CLI bugfix list 用） */
export function listBugfixes(db: SqliteDatabase, project?: string): Array<BugfixHint & { name: string }> {
  const rows = db
    .prepare(
      `SELECT e.eid, e.name,
              (SELECT json_extract(value,'$') FROM element_fields WHERE eid=e.eid AND key='kind') kind,
              (SELECT json_extract(value,'$') FROM element_fields WHERE eid=e.eid AND key='statement') statement,
              (SELECT json_extract(value,'$') FROM element_fields WHERE eid=e.eid AND key='symptom') symptom,
              (SELECT json_extract(value,'$') FROM element_fields WHERE eid=e.eid AND key='commit') commit_hash,
              (SELECT json_extract(value,'$') FROM element_fields WHERE eid=e.eid AND key='site') site
       FROM elements e
       WHERE e.type = 'constraint' AND e.deleted_at IS NULL AND e.state != 'missing'
         AND (SELECT json_extract(value,'$') FROM element_fields WHERE eid=e.eid AND key='tier') = 'bugfix'
         ${project ? "AND e.ref LIKE ?" : ''}
       ORDER BY e.eid`,
    )
    .all(...(project ? [`${project}:constraint:bugfix:%`] : [])) as Array<{
    eid: number;
    name: string;
    kind: string | null;
    statement: string | null;
    symptom: string | null;
    commit_hash: string | null;
    site: string | null;
  }>;
  return rows.map((r) => ({
    eid: r.eid,
    name: r.name,
    kind: r.kind ?? '',
    statement: r.statement ?? '',
    symptom: r.symptom ?? '',
    commit: r.commit_hash ?? '',
    site: r.site ?? '',
  }));
}

/** 给渲染用：L1 的人话标签 */
export function bugfixLabel(kind: string): string {
  return constraintLabel(kind);
}
