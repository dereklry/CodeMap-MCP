/**
 * 账本外发（step15）：一条逻辑 diff = 一个能进 git 的 JSON。
 *
 * 为什么不在库里待着就好：SQLite 是**这台机器**的账。换一台机器、或团队共用一台 MCP 主机，
 * 逻辑 diff 就断了。JSON 跟着代码走，git 同步到哪，账就能用 `logic import` 合到哪。
 *
 * 三条边界：
 *   1. JSON 是**逻辑内容**，不带本机提交 sha（那东西换台机器就没有意义）；只带基准 base。
 *   2. 默认**不带原话**：原话留在本机账本里核对用，外发只带 intentAi（提炼版）。
 *      要完整备份才 `--with-quote`，放在 `private` 段，明说它不是给团队看的。
 *   3. 身份是 `uid` 不是 C-号：C-号是自增的，导入别机账本必撞号；uid 才不会。
 */

import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { SqliteDatabase } from '../store/sqlite.js';
import type { ChangeRow, LogicResult } from './logic.js';
import { getChange, PLAN_STATUSES } from './logic.js';
import { auditChange, type AuditReport } from './logic-audit.js';
import { nowIso } from '../store/db.js';
import { listProjects } from './projects.js';

export const LEDGER_SCHEMA = 'codemap.logic.v1';

export interface ExportOptions {
  /** 连原话一起导出（私有备份用；默认不带） */
  withQuote?: boolean;
  /** 输出目录（相对仓库根；默认 docs/logic） */
  outDir?: string | null;
  /** 已经算好的回审（归档时传，免得再算一遍）；不传就现算 */
  audit?: AuditReport | null;
}

export interface ExportOutcome {
  id: number;
  uid: string;
  rel: string;
  abs: string;
  json: Record<string, unknown>;
}

export interface ImportOptions {
  /** 指定落到哪个项目（项目名或 id）；不传就按 JSON 里的项目名匹配 */
  project?: string | null;
  dryRun?: boolean;
}

export interface ImportOutcome {
  file: string;
  uid: string;
  originId: number;
  existed: boolean;
  id?: number;
  projectId: number | null;
  dryRun?: boolean;
}

export interface ImportSummary {
  items: ImportOutcome[];
  imported: number;
  skipped: number;
  failed: Array<{ file: string; hint: string }>;
}

/** `docs/logic/C-092.json`：三位补零，目录里按时间排得整齐 */
export function ledgerRelPath(id: number): string {
  return `docs/logic/C-${String(id).padStart(3, '0')}.json`;
}

/** 老账/手工插入的行可能没 uid：导出前补一个，并写回库（否则每次导出都换身份） */
function ensureUid(db: SqliteDatabase, ch: ChangeRow): string {
  if (ch.uid) return ch.uid;
  const uid = randomUUID();
  db.prepare('UPDATE changes SET uid = ? WHERE id = ?').run(uid, ch.id);
  ch.uid = uid;
  return uid;
}

function projectName(db: SqliteDatabase, id: number | null): string | null {
  if (id == null) return null;
  return listProjects(db).find((p) => p.id === id)?.name ?? null;
}

/** 纯函数：把一行账变成外发 JSON（不碰磁盘） */
export function buildLedgerJson(db: SqliteDatabase, root: string, ch: ChangeRow, opts: ExportOptions = {}): Record<string, unknown> {
  const uid = ensureUid(db, ch);
  const units = ch.units.map((u) => ({
    path: u.path,
    unit: u.unit,
    kind: u.kind,
    linesAdded: u.linesAdded,
    linesRemoved: u.linesRemoved,
    outOfScope: u.outOfScope,
    why: u.why,
    evidence: u.evidence,
    beforeHash: u.beforeHash,
    afterHash: u.afterHash,
  }));
  // 回审快照：导出的那一刻结论是什么，就记什么。别让"另一台机器现在算"改写了当时结论
  let audit: AuditReport | null = null;
  if (opts.audit !== undefined) audit = opts.audit;
  else {
    try {
      audit = auditChange(db, root, ch);
    } catch {
      audit = null;
    }
  }
  const auditJson = audit
    ? {
        verdict: audit.verdict,
        reason: audit.reason,
        totals: audit.totals,
        claims: audit.claims.map((c) => ({
          path: c.claim.path,
          unit: c.claim.unit,
          slot: c.claim.slot,
          text: c.claim.text,
          verdict: c.verdict,
          why: c.why,
        })),
        unclaimed: audit.unclaimed.map((u) => ({
          path: u.path,
          unit: u.unit,
          level: u.level,
          changedSlots: u.changedSlots,
          why: u.why,
          inNotTouch: u.inNotTouch,
        })),
      }
    : null;

  const doc: Record<string, unknown> = {
    schema: LEDGER_SCHEMA,
    uid,
    origin: { id: ch.id, project: projectName(db, ch.projectId), at: ch.at },
    status: ch.status,
    late: ch.late,
    retro: ch.retro,
    // 外发只带提炼版。原话（quote）在下面 private 段，默认不出现
    intentAi: ch.intentAi || null,
    intent: ch.intent,
    summary: ch.summary,
    before: ch.planBefore,
    after: ch.planAfter,
    base: ch.baseCommit,
    touch: ch.declaredTouch,
    notTouch: ch.declaredNotTouch,
    stories: ch.stories.map((s) => ({
      key: s.key,
      title: s.title,
      intent: s.intent,
      claim: s.claim,
      touch: s.touch,
      notTouch: s.notTouch,
    })),
    claims: ch.claims.map((c) => ({ story: c.story, path: c.path, unit: c.unit, slot: c.slot, text: c.text })),
    agent: {
      name: ch.aiAgent || null,
      key: ch.aiAgentKey || null,
      version: ch.aiAgentVersion || null,
    },
    model: {
      name: ch.aiModel || null,
      effort: ch.aiEffort || null,
      key: ch.aiModelKey || null,
      effortRaw: ch.aiEffortRaw || null,
      source: ch.aiSource || null,
    },
    confirmedAt: ch.confirmedAt,
    frozenHash: ch.frozenHash,
    measured: {
      stat: ch.scopeStat,
      units,
    },
    audit: auditJson,
    exportedAt: nowIso(),
  };
  if (opts.withQuote && ch.quote) {
    doc.private = { quote: ch.quote, quoteNote: ch.quoteNote || null };
  }
  return doc;
}

/** 写一份账本 JSON；归档与 `logic export` 共用 */
export function writeLedgerJson(
  db: SqliteDatabase,
  root: string,
  ref: ChangeRow | number,
  opts: ExportOptions = {},
): LogicResult<ExportOutcome> {
  let ch: ChangeRow;
  if (typeof ref === 'number') {
    const one = getChange(db, ref);
    if (!one.ok) return one;
    ch = one.data;
  } else {
    ch = ref;
  }
  const json = buildLedgerJson(db, root, ch, opts);
  const rel = opts.outDir ? join(opts.outDir, `C-${String(ch.id).padStart(3, '0')}.json`) : ledgerRelPath(ch.id);
  const abs = resolve(root, rel);
  try {
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, JSON.stringify(json, null, 2) + '\n', 'utf8');
  } catch (e) {
    return { ok: false, reason: 'write_failed', hint: `写不了 ${rel}：${(e as Error).message}` };
  }
  return { ok: true, data: { id: ch.id, uid: String(json.uid), rel, abs, json } };
}

interface LedgerDoc {
  schema?: string;
  uid?: string;
  origin?: { id?: number; project?: string | null; at?: string };
  status?: string;
  late?: boolean;
  retro?: boolean;
  intentAi?: string | null;
  intent?: string | null;
  summary?: string | null;
  before?: string | null;
  after?: string | null;
  base?: string | null;
  touch?: string[];
  notTouch?: string[];
  stories?: Array<{ key?: string; title?: string; intent?: string | null; claim?: string | null; touch?: string[]; notTouch?: string[] }>;
  claims?: Array<{ story?: string | null; path?: string; unit?: string | null; slot?: string | null; text?: string }>;
  agent?: { name?: string | null; key?: string | null; version?: string | null };
  model?: { name?: string | null; effort?: string | null; key?: string | null; effortRaw?: string | null; source?: string | null };
  measured?: { stat?: Record<string, unknown> | null; units?: Array<Record<string, unknown>> };
  confirmedAt?: string | null;
  frozenHash?: string | null;
  private?: { quote?: string; quoteNote?: string | null };
}

function resolveProject(db: SqliteDatabase, spec: string): number | null {
  const n = Number(spec);
  if (Number.isFinite(n) && n > 0) return n;
  const all = listProjects(db);
  return all.find((p) => p.name === spec)?.id ?? all.find((p) => p.name.toLowerCase() === spec.toLowerCase())?.id ?? null;
}

/** 把一份 JSON 合进本机账本。同 uid 一律跳过——本机记录优先，不拿外来的覆盖它 */
export function importLedgerJson(
  db: SqliteDatabase,
  root: string,
  file: string,
  opts: ImportOptions = {},
): LogicResult<ImportOutcome> {
  let doc: LedgerDoc;
  try {
    doc = JSON.parse(readFileSync(file, 'utf8')) as LedgerDoc;
  } catch (e) {
    return { ok: false, reason: 'read_failed', hint: `读不了 ${file}：${(e as Error).message}` };
  }
  if (doc.schema !== LEDGER_SCHEMA) {
    return { ok: false, reason: 'bad_schema', hint: `不是 ${LEDGER_SCHEMA}（文件里是 ${doc.schema ?? '空'}）` };
  }
  const uid = (doc.uid ?? '').trim();
  if (!uid) return { ok: false, reason: 'missing_uid', hint: '没有 uid：外发件无法去重，拒绝导入（别靠 C-号，跨机会撞）' };
  const originId = Number(doc.origin?.id ?? 0);

  const hit = db.prepare('SELECT id FROM changes WHERE uid = ?').get(uid) as { id: number } | undefined;
  if (hit) {
    return { ok: true, data: { file, uid, originId, existed: true, id: Number(hit.id), projectId: null } };
  }

  let projectId: number | null = null;
  if (opts.project) {
    projectId = resolveProject(db, opts.project);
    if (projectId == null) return { ok: false, reason: 'bad_project', hint: `找不到项目「${opts.project}」：先建项目，或用 --project <id>` };
  } else if (doc.origin?.project) {
    projectId = resolveProject(db, doc.origin.project);
  }
  if (opts.dryRun) {
    return { ok: true, data: { file, uid, originId, existed: false, projectId, dryRun: true } };
  }

  const at = doc.origin?.at ?? nowIso();
  const status = doc.status && (PLAN_STATUSES as readonly string[]).includes(doc.status) ? doc.status : 'applied';
  const stat = doc.measured?.stat ? { ...doc.measured.stat, base: doc.base ?? null } : null;
  const ins = db.prepare(
    `INSERT INTO changes (at, source, intent, summary, elements, status, declared_touch, declared_not_touch,
                          plan_before, plan_after, base_commit, out_of_scope, scope_stat, confirmed_at, frozen_hash,
                          retro, late, quote, quote_note, project_id, uid, intent_ai, ai_model, ai_effort,
                          ai_agent, ai_agent_key, ai_agent_version, ai_model_key, ai_effort_raw, ai_source)
     VALUES (?, 'import', ?, ?, '[]', ?, ?, ?, ?, ?, ?, '[]', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
             ?, ?, ?, ?, ?, ?)`,
  );
  const r = ins.run(
    at,
    doc.intent ?? null,
    doc.summary ?? null,
    status,
    JSON.stringify(doc.touch ?? []),
    JSON.stringify(doc.notTouch ?? []),
    doc.before ?? null,
    doc.after ?? null,
    doc.base ?? null,
    stat ? JSON.stringify(stat) : null,
    doc.confirmedAt ?? null,
    doc.frozenHash ?? null,
    doc.retro ? 1 : 0,
    doc.late ? 1 : 0,
    doc.private?.quote ?? null,
    doc.private?.quoteNote ?? null,
    projectId,
    uid,
    doc.intentAi ?? null,
    doc.model?.name ?? null,
    doc.model?.effort ?? null,
    doc.agent?.name ?? null,
    doc.agent?.key ?? null,
    doc.agent?.version ?? null,
    doc.model?.key ?? null,
    doc.model?.effortRaw ?? null,
    doc.model?.source ?? null,
  );
  const id = Number(r.lastInsertRowid);

  // 故事与断言照抄：它们是"当时声明过什么"，导入机不该重写
  const insStory = db.prepare(
    'INSERT INTO change_stories (change_id, key, title, intent, claim, touch, not_touch, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  );
  (doc.stories ?? []).forEach((s, i) => {
    insStory.run(id, s.key ?? String.fromCharCode(65 + i), s.title ?? '（无标题）', s.intent ?? null, s.claim ?? null, JSON.stringify(s.touch ?? []), JSON.stringify(s.notTouch ?? []), at);
  });
  const insClaim = db.prepare('INSERT INTO change_claims (change_id, story, path, unit, slot, text, at) VALUES (?, ?, ?, ?, ?, ?, ?)');
  for (const c of doc.claims ?? []) {
    if (!c.path || !c.text) continue;
    insClaim.run(id, c.story ?? null, c.path, c.unit ?? null, c.slot ?? null, c.text, at);
  }
  // 实测单元：eid 是本机索引的产物，跨机无意义，留空；路径/符号/哈希/行数是可复算的
  const insUnit = db.prepare(
    `INSERT INTO change_units (change_id, eid, path, unit, kind, before_hash, after_hash, lines_added, lines_removed,
                               out_of_scope, why, evidence, at)
     VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const u of doc.measured?.units ?? []) {
    const path = String(u.path ?? '');
    if (!path) continue;
    insUnit.run(
      id,
      path,
      u.unit == null ? null : String(u.unit),
      String(u.kind ?? 'modified'),
      u.beforeHash == null ? null : String(u.beforeHash),
      u.afterHash == null ? null : String(u.afterHash),
      Number(u.linesAdded ?? 0),
      Number(u.linesRemoved ?? 0),
      u.outOfScope ? 1 : 0,
      u.why == null ? null : String(u.why),
      u.evidence == null ? null : String(u.evidence),
      at,
    );
  }
  return { ok: true, data: { file, uid, originId, existed: false, id, projectId } };
}

/** 导入一个文件或一个目录（目录里所有 .json 按文件名顺序） */
export function importLedgerPath(db: SqliteDatabase, root: string, target: string, opts: ImportOptions = {}): ImportSummary {
  const abs = resolve(root, target);
  let files: string[] = [];
  try {
    files = statSync(abs).isDirectory() ? readdirSync(abs).filter((f) => f.toLowerCase().endsWith('.json')).sort().map((f) => join(abs, f)) : [abs];
  } catch (e) {
    return { items: [], imported: 0, skipped: 0, failed: [{ file: abs, hint: `找不到 ${target}：${(e as Error).message}` }] };
  }
  const summary: ImportSummary = { items: [], imported: 0, skipped: 0, failed: [] };
  for (const f of files) {
    const r = importLedgerJson(db, root, f, opts);
    if (!r.ok) {
      summary.failed.push({ file: f, hint: r.hint });
      continue;
    }
    summary.items.push(r.data);
    if (r.data.existed) summary.skipped++;
    else summary.imported++;
  }
  return summary;
}

export function renderExport(r: LogicResult<ExportOutcome>): string {
  if (!r.ok) return `导出失败：${r.hint}`;
  const n = r.data.json.measured as { units?: unknown[] } | null;
  return `✔ C-${r.data.id} → ${r.data.rel}（${n?.units?.length ?? 0} 个实测单元，uid ${r.data.uid.slice(0, 8)}）`;
}

export function renderImport(s: ImportSummary): string {
  const L: string[] = [];
  if (s.imported) L.push(`✔ 导入 ${s.imported} 条`);
  if (s.skipped) L.push(`· 跳过 ${s.skipped} 条（uid 已在账上）`);
  for (const it of s.items) {
    L.push(`  ${it.existed ? '=' : '+'} ${it.file.split(/[\\/]/).pop()} → ${it.id ? 'C-' + it.id : '（预演）'}${it.originId ? `（远端 C-${it.originId}）` : ''}${it.projectId == null ? ' · 未归户' : ''}`);
  }
  for (const f of s.failed) L.push(`✖ ${f.file}：${f.hint}`);
  return L.join('\n') || '（没有可导入的 JSON）';
}
