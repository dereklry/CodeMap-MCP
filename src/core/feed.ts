/**
 * change_feed：最近发生了什么——**按批次**，不是按字段。
 *
 * 一次抽取 / 一次 UI 编辑 / 一次 MCP 写入 = 一条 `batch.end` 摘要（events.batch_id, v6）。
 * 这样 AI 看到的是「跑了一次抽取，+148 文件 / +27 模块 / +1590 符号」，而不是 30 行 `line 11→15`。
 */

import type { SqliteDatabase } from '../store/sqlite.js';

export interface FeedBatch {
  seq: number;
  id: string;
  source: string;
  at: string;
  summary: Record<string, unknown>;
}

export interface FeedData {
  batches: FeedBatch[];
  since: number;
  cursor: number;
  totalBatches: number;
}

export function changeFeed(db: SqliteDatabase, since = 0, limit = 8): FeedData {
  const rows = db
    .prepare(
      `SELECT seq, batch_id, source, at, payload FROM events
       WHERE type = 'batch.end' AND seq > ? ORDER BY seq DESC LIMIT ?`,
    )
    .all(since, Math.max(1, Math.min(30, limit))) as Array<{
    seq: number;
    batch_id: string | null;
    source: string | null;
    at: string;
    payload: string | null;
  }>;
  let summary: Record<string, unknown> = {};
  const batches: FeedBatch[] = [];
  // E-2466：change_record 的 intent 随批次一起给——批次行能读到"为什么改"，不只看 tool 名
  const changeOf = db.prepare(
    "SELECT payload FROM events WHERE type = 'change.recorded' AND batch_id = ? ORDER BY seq DESC LIMIT 1",
  );
  for (const r of rows) {
    try {
      summary = r.payload ? (JSON.parse(r.payload) as Record<string, unknown>) : {};
    } catch {
      summary = {};
    }
    if (r.batch_id) {
      const ch = changeOf.get(r.batch_id) as { payload: string } | undefined;
      if (ch) {
        try {
          const p = JSON.parse(ch.payload) as { intent?: string; elements?: number[] };
          if (p.intent) summary = { ...summary, intent: p.intent, elements: p.elements ?? [] };
        } catch {
          /* 坏 payload 忽略 */
        }
      }
    }
    batches.push({ seq: r.seq, id: r.batch_id ?? '?', source: r.source ?? '?', at: r.at, summary });
  }
  const cursor = (db.prepare('SELECT MAX(seq) s FROM events').get() as { s: number | null }).s ?? since;
  const totalBatches = (
    db.prepare("SELECT COUNT(*) c FROM events WHERE type = 'batch.end'").get() as { c: number }
  ).c;
  return { batches, since, cursor, totalBatches };
}
