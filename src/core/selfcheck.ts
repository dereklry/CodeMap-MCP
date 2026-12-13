/** 自身健康自检：构建新鲜度、运行态、库水位、历史噪声、结构完整性。全部只读、确定性。 */

import { readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import type { SqliteDatabase } from '../store/sqlite.js';
import { nowIso } from '../store/db.js';
import { tierForFiles, type TierBudget } from './budget.js';

export interface Freshness {
  srcNewest: { file: string; at: string } | null;
  distNewest: { file: string; at: string } | null;
  behind: boolean;
  newerFiles: number;
  checked: boolean;
}

export interface SelfCheckData {
  generatedAt: string;
  freshness: Freshness;
  runtime: { pid: number; uptimeSec: number; startedAt: string; node: string; execPath: string };
  db: { path: string; sizeBytes: number; elements: number; fields: number; edges: { auto: number; manual: number } };
  history: { total: number; noop: number; ratio: number };
  integrity: { danglingEdges: number; staleFields: number; schemaVersion: number; missingProject: boolean; unownedCode: number };
  /** 按 sync_state 文件数分档的默认预算（E-2471） */
  tier: TierBudget;
  last: { eventAt: string | null; extractAt: string | null };
}

/** 目录里最新的普通文件（跳过 node_modules / 隐藏目录 / .map） */
function newestFile(dir: string): { mtime: number; file: string } | null {
  const acc = { mtime: 0, file: '' };
  const walk = (d: string): void => {
    let names: string[];
    try {
      names = readdirSync(d);
    } catch {
      return;
    }
    for (const name of names) {
      if (name === 'node_modules' || name.startsWith('.')) continue;
      const p = path.join(d, name);
      let st;
      try {
        st = statSync(p);
      } catch {
        continue;
      }
      if (st.isDirectory()) walk(p);
      else if (st.isFile() && !name.endsWith('.map') && st.mtimeMs > acc.mtime) {
        acc.mtime = st.mtimeMs;
        acc.file = p;
      }
    }
  };
  walk(dir);
  return acc.file ? { mtime: acc.mtime, file: acc.file } : null;
}

/** 比 dist 新的源文件数（只数 .ts，避免把 md/资源算进去） */
function countNewerThan(dir: string, cutoff: number): number {
  let n = 0;
  const walk = (d: string): void => {
    let names: string[];
    try {
      names = readdirSync(d);
    } catch {
      return;
    }
    for (const name of names) {
      const p = path.join(d, name);
      let st;
      try {
        st = statSync(p);
      } catch {
        continue;
      }
      if (st.isDirectory()) walk(p);
      else if (st.isFile() && name.endsWith('.ts') && st.mtimeMs > cutoff) n++;
    }
  };
  walk(dir);
  return n;
}

/** 构建是否落后源码：src 最新 mtime 比 dist 新 → 提醒先 npm run build 再重启（1s 容差） */
export function buildFreshness(root: string): Freshness {
  const src = newestFile(path.join(root, 'src'));
  const dist = newestFile(path.join(root, 'dist'));
  if (!src || !dist) {
    return {
      srcNewest: src ? { file: src.file, at: new Date(src.mtime).toISOString() } : null,
      distNewest: dist ? { file: dist.file, at: new Date(dist.mtime).toISOString() } : null,
      behind: false,
      newerFiles: 0,
      checked: false,
    };
  }
  const behind = src.mtime > dist.mtime + 1000;
  return {
    srcNewest: { file: src.file, at: new Date(src.mtime).toISOString() },
    distNewest: { file: dist.file, at: new Date(dist.mtime).toISOString() },
    behind,
    newerFiles: behind ? countNewerThan(path.join(root, 'src'), dist.mtime) : 0,
    checked: true,
  };
}

export function selfCheckData(db: SqliteDatabase, root: string): SelfCheckData {
  const one = <T,>(sql: string, ...p: unknown[]): T => db.prepare(sql).get(...p) as T;
  const alive = 'e.deleted_at IS NULL AND e.eid NOT IN (SELECT eid FROM element_tombstones)';

  const dbPath = path.join(root, '.codemap', 'plat.db');
  let sizeBytes = 0;
  try {
    sizeBytes = statSync(dbPath).size;
  } catch {
    /* 库还没建 */
  }

  const hist = one<{ total: number; noop: number }>(
    'SELECT COUNT(*) total, COALESCE(SUM(CASE WHEN before = after THEN 1 ELSE 0 END), 0) noop FROM field_history',
  );
  const startedAt = new Date(Date.now() - process.uptime() * 1000).toISOString();

  return {
    generatedAt: nowIso(),
    freshness: buildFreshness(root),
    runtime: {
      pid: process.pid,
      uptimeSec: Math.round(process.uptime()),
      startedAt,
      node: process.version,
      execPath: process.execPath,
    },
    db: {
      path: dbPath,
      sizeBytes,
      elements: one<{ c: number }>(`SELECT COUNT(*) c FROM elements e WHERE ${alive}`).c,
      fields: one<{ c: number }>(`SELECT COUNT(*) c FROM element_fields f JOIN elements e ON e.eid = f.eid WHERE ${alive}`).c,
      edges: {
        auto: one<{ c: number }>("SELECT COUNT(*) c FROM relations WHERE provenance = 'auto'").c,
        manual: one<{ c: number }>("SELECT COUNT(*) c FROM relations WHERE provenance = 'manual'").c,
      },
    },
    history: {
      total: hist.total,
      noop: hist.noop,
      ratio: hist.total ? Math.round((hist.noop / hist.total) * 100) / 100 : 0,
    },
    integrity: {
      danglingEdges: one<{ c: number }>(
        `SELECT COUNT(*) c FROM relations r
         WHERE NOT EXISTS (SELECT 1 FROM elements e WHERE e.eid = r.src AND ${alive})
            OR NOT EXISTS (SELECT 1 FROM elements e WHERE e.eid = r.dst AND ${alive})`,
      ).c,
      staleFields: one<{ c: number }>("SELECT COUNT(*) c FROM element_fields WHERE state = 'stale'").c,
      // 元素归属必须分离：代码元素一律要有 project_id（多项目下"谁家的"要能回答）
      unownedCode: one<{ c: number }>(
        `SELECT COUNT(*) c FROM elements e WHERE ${alive}
           AND e.type IN ('code_module','code_symbol') AND e.project_id IS NULL`,
      ).c,
      schemaVersion: one<{ v: number | null }>('SELECT MAX(version) v FROM schema_versions').v ?? 0,
      missingProject: !one<{ c: number }>("SELECT COUNT(*) c FROM elements WHERE type = 'project'").c,
    },
    last: {
      eventAt: (one<{ at: string | null }>('SELECT MAX(at) at FROM events')).at ?? null,
      extractAt: (one<{ at: string | null }>('SELECT MAX(indexed_at) at FROM sync_state')).at ?? null,
    },
    tier: tierForFiles(one<{ c: number }>('SELECT COUNT(*) c FROM sync_state').c),
  };
}
