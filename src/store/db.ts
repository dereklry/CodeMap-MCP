/** 打开/迁移平台库（.codemap/plat.db） */

import { mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDatabase, type SqliteDatabase } from './sqlite.js';
import { upgrade } from './migrations.js';
import { BUILTIN_TYPES } from '../types.js';

export const DB_DIR = '.codemap';
export const DB_FILE = 'plat.db';

export function dbPathFor(projectRoot: string): string {
  return path.join(projectRoot, DB_DIR, DB_FILE);
}

export function nowIso(): string {
  return new Date().toISOString();
}

function schemaSql(): string {
  // 运行时从自身目录读（dist/store/schema.sql，由 copy-assets 拷入）
  const p = fileURLToPath(new URL('./schema.sql', import.meta.url));
  return readFileSync(p, 'utf8');
}

export function openDb(projectRoot: string): SqliteDatabase {
  mkdirSync(path.join(projectRoot, DB_DIR), { recursive: true });
  const db = createDatabase(dbPathFor(projectRoot));
  // WAL：读写并发；node:sqlite 是真 SQLite
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  // 多客户端并发写（D35）：等锁 10s 再报错，别让第二个 agent 一碰写就 SQLITE_BUSY
  db.pragma('busy_timeout = 10000');
  db.pragma('foreign_keys = ON');
  migrate(db);
  upgrade(db);
  return db;
}

export function migrate(db: SqliteDatabase): void {
  db.exec(schemaSql());
  const has = db.prepare('SELECT version FROM schema_versions WHERE version = 1').get();
  if (!has) {
    db.prepare('INSERT INTO schema_versions (version, applied_at, description) VALUES (?, ?, ?)')
      .run(1, nowIso(), 'M0 baseline');
  }
  seedTypes(db);
}

/** 内置类型幂等写入（用户可新增类型，内置的不覆盖） */
export function seedTypes(db: SqliteDatabase): void {
  const ins = db.prepare(
    'INSERT OR IGNORE INTO element_types (type, label, icon, color, schema, builtin, created_at) VALUES (?, ?, ?, ?, ?, 1, ?)',
  );
  for (const t of BUILTIN_TYPES) {
    ins.run(t.type, t.label, t.icon ?? null, t.color ?? null, JSON.stringify(t.fields ?? []), nowIso());
  }
}

/** 追加事件（SSE / 回放的唯一序列）。处于批次中时自动带 batch_id/source（v6）。 */
export function appendEvent(db: SqliteDatabase, type: string, payload: unknown): number {
  const b = BATCH;
  const r = db
    .prepare('INSERT INTO events (at, type, payload, batch_id, source) VALUES (?, ?, ?, ?, ?)')
    .run(nowIso(), type, JSON.stringify(payload ?? null), b?.id ?? null, b?.source ?? null);
  return Number(r.lastInsertRowid);
}

// ---------- 批次（P3）：一次抽取 / 一次 UI 编辑 / 一次 MCP 写入 = 一条摘要 ----------
interface BatchState {
  id: string;
  source: string;
  notes: Record<string, unknown>;
}
let BATCH: BatchState | null = null;

/**
 * 写入归属（D35）：同一个库会被多个 MCP 客户端写，`source='mcp'` 分不出是谁。
 * 接上 initialize 的 clientInfo 后由 startMcpServer 调一次；CLI/UI 不设＝不带 actor。
 */
let ACTOR: string | null = null;

export function setWriteActor(actor: string | null): void {
  ACTOR = actor && actor.trim() ? actor.trim() : null;
}

export function currentActor(): string | null {
  return ACTOR;
}

export function currentBatch(): { id: string; source: string } | null {
  return BATCH ? { id: BATCH.id, source: BATCH.source } : null;
}

/** 在本批次摘要里补一句（如 "改了哪个元素"），最多几个字段，别塞大对象 */
export function batchNote(patch: Record<string, unknown>): void {
  if (BATCH) Object.assign(BATCH.notes, patch);
}

/**
 * 建一个批次跑一段逻辑：期间所有 appendEvent 都带同一个 batch_id；
 * 结束时落一条 `batch.end` 摘要（change_feed 只读它）。嵌套调用沿用外层批次。
 */
export function runBatch<T>(db: SqliteDatabase, source: string, meta: Record<string, unknown>, fn: () => T): T {
  if (BATCH) return fn();
  const id = `B-${Date.now().toString(36)}-${source}`;
  BATCH = { id, source, notes: {} };
  let failed = false;
  try {
    return fn();
  } catch (err) {
    failed = true;
    throw err;
  } finally {
    const notes = BATCH?.notes ?? {};
    BATCH = null;
    try {
      // 摘要事件本身也挂同一个 batch_id：change_feed 用 seq 做游标
      const payload = { ...meta, ...notes, failed, ...(ACTOR ? { actor: ACTOR } : {}) };
      const r = db
        .prepare('INSERT INTO events (at, type, payload, batch_id, source) VALUES (?, ?, ?, ?, ?)')
        .run(nowIso(), 'batch.end', JSON.stringify(payload), id, source);
      void r;
    } catch {
      /* 批次摘要写失败不影响主流程 */
    }
  }
}
