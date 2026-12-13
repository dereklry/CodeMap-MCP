/**
 * SQLite 适配层（node:sqlite → better-sqlite3 形状）
 *
 * 结构照 codegraph/src/db/sqlite-adapter.ts（MIT，见 NOTICE），只保留我们需要的最小面：
 * prepare/exec/pragma/transaction/close。node:sqlite 是 Node 内置的真实 SQLite，
 * 支持 WAL + FTS5，因此本项目零编译、零服务。
 */

import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

export interface SqliteStatement {
  run(...params: unknown[]): { changes: number; lastInsertRowid: number | bigint };
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}

export interface SqliteDatabase {
  prepare(sql: string): SqliteStatement;
  exec(sql: string): void;
  pragma(str: string, options?: { simple?: boolean }): unknown;
  transaction<T>(fn: (...args: never[]) => T): (...args: never[]) => T;
  close(): void;
  readonly open: boolean;
}

interface NodeSqliteDb {
  prepare(sql: string): {
    run(...p: unknown[]): { changes?: number | bigint; lastInsertRowid?: number | bigint };
    get(...p: unknown[]): unknown;
    all(...p: unknown[]): unknown[];
  };
  exec(sql: string): void;
  close(): void;
  isOpen?: boolean;
}

/**
 * 多客户端并发写（D35，2026-11-03）：同一个 plat.db 会被多个 MCP 进程同时打开
 * （DSH / WorkBuddy / Claude Code 各拉一个 stdio 子进程）。WAL 允许一写多读，
 * 但写事务之间仍会撞锁，所以两件事必须一起做：
 *   ① `busy_timeout`（openDb 里设 10s）——等锁，而不是立刻抛 SQLITE_BUSY；
 *   ② **BEGIN IMMEDIATE**——开事务就拿写锁。原来用裸 BEGIN（deferred），
 *      "先读后写"的事务会在升级写锁时和别的进程互等 → SQLITE_BUSY 且 busy_timeout 不救。
 */
const BUSY_RETRY = 3;

function isBusy(err: unknown): boolean {
  const e = err as { code?: unknown; message?: unknown; errcode?: unknown };
  const code = typeof e?.code === 'string' ? e.code : '';
  const msg = typeof e?.message === 'string' ? e.message : String(err ?? '');
  return code.includes('SQLITE_BUSY') || /database is locked|SQLITE_BUSY/i.test(msg);
}

/** 同步让出 50/100/150ms——MCP 工具调用是同步栈，不能用 await 打断事务语义 */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

class NodeSqliteAdapter implements SqliteDatabase {
  private db: NodeSqliteDb;
  private txDepth = 0;

  constructor(dbPath: string, opts?: { readOnly?: boolean }) {
    const mod = require('node:sqlite') as {
      DatabaseSync: new (p: string, o?: { readOnly?: boolean }) => NodeSqliteDb;
    };
    this.db = opts?.readOnly ? new mod.DatabaseSync(dbPath, { readOnly: true }) : new mod.DatabaseSync(dbPath);
  }

  get open(): boolean {
    // node:sqlite 暴露 isOpen；旧版本没有就当它开着（close 是幂等的）
    return this.db.isOpen !== false;
  }

  prepare(sql: string): SqliteStatement {
    const stmt = this.db.prepare(sql);
    return {
      run: (...params: unknown[]) => {
        const r = stmt.run(...params);
        return { changes: Number(r?.changes ?? 0), lastInsertRowid: r?.lastInsertRowid ?? 0 };
      },
      get: (...params: unknown[]) => stmt.get(...params),
      all: (...params: unknown[]) => stmt.all(...params),
    };
  }

  exec(sql: string): void {
    this.db.exec(sql);
  }

  pragma(str: string, options?: { simple?: boolean }): unknown {
    const trimmed = str.trim();
    if (trimmed.includes('=')) {
      this.exec(`PRAGMA ${trimmed}`);
      return undefined;
    }
    const row = this.prepare(`PRAGMA ${trimmed}`).get();
    if (options?.simple) {
      return row && typeof row === 'object' ? Object.values(row as Record<string, unknown>)[0] : row;
    }
    return row;
  }

  transaction<T>(fn: (...args: never[]) => T): (...args: never[]) => T {
    return (...args: never[]) => {
      // 嵌套调用直接并入外层事务（BEGIN 嵌套会抛错；codegraph 同做法）
      if (this.txDepth > 0) {
        this.txDepth++;
        try {
          return fn(...args);
        } finally {
          this.txDepth--;
        }
      }
      // 多进程并发写：撞锁就整体重来（ROLLBACK 后不会有半截状态）
      for (let attempt = 0; ; attempt++) {
        this.db.exec('BEGIN IMMEDIATE');
        this.txDepth = 1;
        try {
          const out = fn(...args);
          this.db.exec('COMMIT');
          this.txDepth = 0;
          return out;
        } catch (err) {
          // ROLLBACK 自己也可能撞锁（很少见）；它失败也不能吞掉原始错误
          try {
            this.db.exec('ROLLBACK');
          } catch {
            /* 事务已经没了 */
          }
          this.txDepth = 0;
          if (attempt < BUSY_RETRY - 1 && isBusy(err)) {
            sleepSync(50 * (attempt + 1));
            continue;
          }
          throw err;
        }
      }
    };
  }

  close(): void {
    if (this.open) this.db.close();
  }
}

export function createDatabase(dbPath: string, opts?: { readOnly?: boolean }): SqliteDatabase {
  return new NodeSqliteAdapter(dbPath, opts);
}
