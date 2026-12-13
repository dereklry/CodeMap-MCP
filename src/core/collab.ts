/**
 * 写面最小闭环（P6：E-2465/E-2466/E-2467/E-2468）。
 *
 * 四个动作都在"AI 不冒充事实"的前提下工作：
 *   - relation_create   ：agent 建的 manual 边默认 pending（D18），人确认才 active；
 *   - relation_set_status：pending → active 是人的确认动作（工具描述写死，事件记 by）；
 *   - change_record     ：改完即登记 intent + elements，进 changes 表与批次；
 *   - field_confirm     ：核对结论写 alignments，字段到 ai_confirm（**永远不写 aligned**，D11）；
 *   - inbox / thread_post：人机交流（open thread + stale 字段 + pending 边）。
 */

import type { SqliteDatabase } from '../store/sqlite.js';
import { appendEvent, nowIso } from '../store/db.js';
import { RELATION_KINDS, type AuthorKind } from '../types.js';
import { ElementService, type Result } from './elements.js';

export interface RelationProposal {
  src: number;
  dst: number;
  kind: string;
  status: 'pending' | 'active';
  existed: boolean;
}

function eidOf(svc: ElementService, key: number | string): number | null {
  const r = svc.get(key, false);
  return r.ok ? r.data.eid : null;
}

/** E-2465：AI 补边。已存在的 active 边不降级；pending 边同内容幂等。 */
export function relationCreate(
  db: SqliteDatabase,
  svc: ElementService,
  input: { src: number | string; dst: number | string; kind: string; label?: string; note?: string; author?: string },
): Result<RelationProposal> {
  const src = eidOf(svc, input.src);
  const dst = eidOf(svc, input.dst);
  if (src == null) return { ok: false, reason: 'not_found', hint: `起点 ${input.src} 不存在。先 element_search 核对。` };
  if (dst == null) return { ok: false, reason: 'not_found', hint: `终点 ${input.dst} 不存在。先 element_search 核对。` };
  if (src === dst) return { ok: false, reason: 'self_link', hint: '不能连到自己。' };
  if (!(RELATION_KINDS as readonly string[]).includes(input.kind)) {
    return { ok: false, reason: 'unknown_kind', hint: `关系 kind 必须是：${RELATION_KINDS.join(', ')}。` };
  }
  const at = nowIso();
  const cur = db
    .prepare('SELECT status, label, note FROM relations WHERE src = ? AND dst = ? AND kind = ?')
    .get(src, dst, input.kind) as { status: string; label: string | null; note: string | null } | undefined;
  if (cur?.status === 'active') {
    return { ok: true, data: { src, dst, kind: input.kind, status: 'active', existed: true } };
  }
  if (cur?.status === 'pending' && cur.label === (input.label ?? null) && cur.note === (input.note ?? null)) {
    return { ok: true, data: { src, dst, kind: input.kind, status: 'pending', existed: true } };
  }
  db.prepare(
    `INSERT INTO relations (src, dst, kind, label, provenance, status, note, created_by, created_at)
     VALUES (?, ?, ?, ?, 'manual', 'pending', ?, ?, ?)
     ON CONFLICT(src, dst, kind) DO UPDATE SET
       label = COALESCE(excluded.label, label), note = COALESCE(excluded.note, note),
       status = CASE WHEN relations.status = 'active' THEN 'active' ELSE 'pending' END`,
  ).run(src, dst, input.kind, input.label ?? null, input.note ?? null, input.author ?? 'agent', at);
  appendEvent(db, 'relation.proposed', { src, dst, kind: input.kind, status: 'pending' });
  return { ok: true, data: { src, dst, kind: input.kind, status: 'pending', existed: false } };
}

/** E-2465 配套：边状态确认。active 是人的动作（D18）；pending 可撤回为待确认。 */
export function setRelationStatus(
  db: SqliteDatabase,
  input: { src: number | string; dst: number | string; kind: string; status: 'active' | 'pending'; by?: AuthorKind },
): Result<RelationProposal> {
  const src = Number(String(input.src).replace(/^E-?/i, ''));
  const dst = Number(String(input.dst).replace(/^E-?/i, ''));
  if (!Number.isFinite(src) || !Number.isFinite(dst)) {
    return { ok: false, reason: 'bad_eid', hint: 'src/dst 要 E-号（如 "E-142"）。' };
  }
  const row = db
    .prepare('SELECT status FROM relations WHERE src = ? AND dst = ? AND kind = ?')
    .get(src, dst, input.kind) as { status: string } | undefined;
  if (!row) return { ok: false, reason: 'not_found', hint: `没有这条边（E-${src} -${input.kind}-> E-${dst}）。先 relation_create。` };
  if (row.status === input.status) {
    return { ok: true, data: { src, dst, kind: input.kind, status: input.status, existed: true } };
  }
  db.prepare('UPDATE relations SET status = ? WHERE src = ? AND dst = ? AND kind = ?').run(input.status, src, dst, input.kind);
  appendEvent(db, input.status === 'active' ? 'relation.confirmed' : 'relation.reopened', {
    src,
    dst,
    kind: input.kind,
    by: input.by ?? 'agent',
  });
  return { ok: true, data: { src, dst, kind: input.kind, status: input.status, existed: true } };
}

/** E-2466：改完即登记意图（intent 写用户意图，不写"修改了文件"）。 */
export function changeRecord(
  db: SqliteDatabase,
  input: { elements: Array<number | string>; intent: string; summary?: string; source?: 'agent' | 'human' | 'git' | 'merge' },
): Result<{ id: number; at: string; elements: number[] }> {
  const eids: number[] = [];
  for (const e of input.elements ?? []) {
    const n = Number(String(e).replace(/^E-?/i, ''));
    if (Number.isFinite(n)) eids.push(n);
  }
  if (!input.intent?.trim()) return { ok: false, reason: 'missing_intent', hint: '给 intent（这次改动的用户意图）。' };
  const at = nowIso();
  const r = db
    .prepare('INSERT INTO changes (at, source, intent, summary, elements) VALUES (?, ?, ?, ?, ?)')
    .run(at, input.source ?? 'agent', input.intent.trim(), input.summary ?? null, JSON.stringify(eids));
  const id = Number(r.lastInsertRowid);
  appendEvent(db, 'change.recorded', { id, intent: input.intent.trim(), elements: eids, summary: input.summary ?? null });
  return { ok: true, data: { id, at, elements: eids } };
}

/** E-2467：字段核对。结论进 alignments，字段到 ai_confirm；aligned 仍只能人（D11）。 */
export function fieldConfirm(
  db: SqliteDatabase,
  input: {
    eid: number | string;
    key: string;
    verdict: 'consistent' | 'unsupported' | 'contradicted' | 'incomplete';
    findings?: string;
    author?: string;
  },
): Result<{ eid: number; key: string; verdict: string; state: 'ai_confirm' }> {
  const eid = Number(String(input.eid).replace(/^E-?/i, ''));
  if (!Number.isFinite(eid)) return { ok: false, reason: 'bad_eid', hint: 'eid 要 E-号（如 "E-142"）。' };
  const verdicts = ['consistent', 'unsupported', 'contradicted', 'incomplete'];
  if (!verdicts.includes(input.verdict)) {
    return { ok: false, reason: 'bad_verdict', hint: `verdict 只能是：${verdicts.join(' / ')}。` };
  }
  const f = db.prepare('SELECT value, state, version FROM element_fields WHERE eid = ? AND key = ?').get(eid, input.key) as
    | { value: string; state: string; version: number }
    | undefined;
  if (!f) return { ok: false, reason: 'not_found', hint: `E-${eid} 没有字段 ${input.key}。先 element_get 看字段。` };
  if (f.state === 'aligned') {
    return { ok: false, reason: 'already_aligned', hint: '该字段已由人确认（aligned）；AI 不再覆盖。要改请让人改。' };
  }
  const at = nowIso();
  const by = input.author ?? 'agent';
  db.prepare('UPDATE element_fields SET state = ?, updated_at = ? WHERE eid = ? AND key = ?').run('ai_confirm', at, eid, input.key);
  db.prepare('INSERT INTO alignments (eid, key, verdict, findings, at, by, field_version) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
    eid,
    input.key,
    input.verdict,
    input.findings ?? null,
    at,
    by,
    f.version,
  );
  appendEvent(db, 'field.confirmed', { eid, key: input.key, verdict: input.verdict, by });
  return { ok: true, data: { eid, key: input.key, verdict: input.verdict, state: 'ai_confirm' } };
}

export interface InboxData {
  threads: Array<{ id: number; eid: number; name: string; title: string | null; status: string; lastAt: string | null; lastBody: string | null }>;
  staleFields: number;
  pendingEdges: number;
  /** 被 hidden 的信息点（默认不提；E-2470） */
  hiddenItems: number;
}

/** E-2468（读）：待处理项＝未关闭讨论 + stale 字段 + 待确认边；hidden 默认不计入（E-2470）。 */
export function inboxData(db: SqliteDatabase, limit = 8): InboxData {
  const threads = db
    .prepare(
      `SELECT t.id, t.eid, e.name, t.title, t.status,
              (SELECT at FROM messages m WHERE m.thread_id = t.id ORDER BY m.id DESC LIMIT 1) lastAt,
              (SELECT body FROM messages m WHERE m.thread_id = t.id ORDER BY m.id DESC LIMIT 1) lastBody
       FROM threads t JOIN elements e ON e.eid = t.eid
       WHERE t.status = 'open' AND e.deleted_at IS NULL
       ORDER BY t.id DESC LIMIT ?`,
    )
    .all(Math.max(1, Math.min(30, limit))) as InboxData['threads'];
  const staleFields = (
    db
      .prepare(
        `SELECT COUNT(*) c FROM element_fields f
         WHERE f.state = 'stale'
           AND NOT EXISTS (SELECT 1 FROM element_curation c WHERE c.eid = f.eid AND c.key IN (f.key, '*') AND c.attention = 'hidden')`,
      )
      .get() as { c: number }
  ).c;
  const pendingEdges = (db.prepare("SELECT COUNT(*) c FROM relations WHERE status = 'pending'").get() as { c: number }).c;
  const hiddenItems = (db.prepare("SELECT COUNT(*) c FROM element_curation WHERE attention = 'hidden'").get() as { c: number }).c;
  return { threads, staleFields, pendingEdges, hiddenItems };
}

/** E-2468（写）：在该元素上发一条消息；没有 open thread 就建一个。 */
export function threadPost(
  db: SqliteDatabase,
  svc: ElementService,
  input: { eid: number | string; body: string; title?: string; author?: string },
): Result<{ threadId: number; eid: number; messages: number }> {
  const eid = eidOf(svc, input.eid);
  if (eid == null) return { ok: false, reason: 'not_found', hint: `元素 ${input.eid} 不存在。先 element_search。` };
  if (!input.body?.trim()) return { ok: false, reason: 'empty_body', hint: 'body 不能为空。' };
  const at = nowIso();
  const author = input.author ?? 'agent';
  let row = db.prepare("SELECT id FROM threads WHERE eid = ? AND status = 'open' ORDER BY id DESC LIMIT 1").get(eid) as
    | { id: number }
    | undefined;
  if (!row) {
    const r = db
      .prepare("INSERT INTO threads (eid, title, status, needs, created_by, created_at) VALUES (?, ?, 'open', 'human', ?, ?)")
      .run(eid, input.title ?? null, author, at);
    row = { id: Number(r.lastInsertRowid) };
  }
  db.prepare('INSERT INTO messages (thread_id, author, author_kind, body, at) VALUES (?, ?, ?, ?, ?)').run(
    row.id,
    author,
    'agent',
    input.body.trim(),
    at,
  );
  const messages = (db.prepare('SELECT COUNT(*) c FROM messages WHERE thread_id = ?').get(row.id) as { c: number }).c;
  appendEvent(db, 'thread.posted', { threadId: row.id, eid, author });
  return { ok: true, data: { threadId: row.id, eid, messages } };
}

/** E-2470：裁剪授权（仅在人授权时）。只影响显示/提示，不影响存在与计算面；恢复用 normal。 */
export function curationSet(
  db: SqliteDatabase,
  svc: ElementService,
  input: { eid: number | string; key?: string; attention: 'watch' | 'normal' | 'muted' | 'hidden'; note?: string },
): Result<{ eid: number; key: string; attention: string; changed: boolean }> {
  const eid = eidOf(svc, input.eid);
  if (eid == null) return { ok: false, reason: 'not_found', hint: `元素 ${input.eid} 不存在。` };
  const attention = input.attention;
  if (!['watch', 'normal', 'muted', 'hidden'].includes(attention)) {
    return { ok: false, reason: 'bad_attention', hint: 'attention 只能是 watch/normal/muted/hidden。' };
  }
  const key = (input.key ?? '*').trim() || '*';
  if (key !== '*') {
    const f = db.prepare('SELECT 1 FROM element_fields WHERE eid = ? AND key = ?').get(eid, key);
    if (!f) return { ok: false, reason: 'not_found', hint: `E-${eid} 没有字段 ${key}。` };
  }
  const cur = db.prepare('SELECT attention, note FROM element_curation WHERE eid = ? AND key = ?').get(eid, key) as
    | { attention: string; note: string | null }
    | undefined;
  if (attention === 'normal') {
    if (!cur) return { ok: true, data: { eid, key, attention, changed: false } };
    db.prepare('DELETE FROM element_curation WHERE eid = ? AND key = ?').run(eid, key);
    appendEvent(db, 'element.curated', { eid, key, attention });
    return { ok: true, data: { eid, key, attention, changed: true } };
  }
  const note = input.note ?? null;
  if (cur?.attention === attention && (cur.note ?? null) === note) {
    return { ok: true, data: { eid, key, attention, changed: false } };
  }
  db.prepare(
    `INSERT INTO element_curation (eid, key, attention, note, at, by) VALUES (?, ?, ?, ?, ?, 'agent')
     ON CONFLICT(eid, key) DO UPDATE SET attention = excluded.attention, note = excluded.note, at = excluded.at, by = excluded.by`,
  ).run(eid, key, attention, note, nowIso());
  appendEvent(db, 'element.curated', { eid, key, attention });
  return { ok: true, data: { eid, key, attention, changed: true } };
}
