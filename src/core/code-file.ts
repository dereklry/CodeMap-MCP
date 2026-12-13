// codemap-shell v1 · models:auto · framework:161066a
/**
 * 代码文件读取（读侧共用）：项目根解析 + 带缓存的行读取 + 元素的当前行范围。
 *
 * 为什么要单独一件：约束状态核对（P1）与依赖用法分析（P3）都要"看当前文件"，
 * 两份实现会漂移；这里固定三个口径：
 *   1. `projects.root` 可能是**相对 scope 根**的（实测：`dsh-CodeMap-MCP`），必须拼回绝对；
 *   2. 缓存必须带 size——Windows 上 mtime 可能同毫秒重复（测试里连续写两次踩过）；
 *   3. 元素的行范围一律取 `code_locations`（与抽取同一口径）。
 */

import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import type { SqliteDatabase } from '../store/sqlite.js';

interface FileCache {
  mtime: number;
  size: number;
  lines: string[];
}
const cache = new Map<string, FileCache>();

export function readLinesCached(abs: string): string[] | null {
  try {
    const st = statSync(abs);
    // @ctl M08 E-9174 读写一致 · codemap shell why E-9174 @ctl-end
    const hit = cache.get(abs);
    if (hit && hit.mtime === st.mtimeMs && hit.size === st.size) return hit.lines;
    const lines = readFileSync(abs, 'utf8').split(/\r?\n/);
    cache.set(abs, { mtime: st.mtimeMs, size: st.size, lines });
    return lines;
  } catch {
    return null;
  }
}

/** 项目根：元素 → project_id → projects.root（相对 scope 根的拼回绝对） */
export function projectRootOf(db: SqliteDatabase, eid: number): string | null {
  const r = db
    .prepare(
      `SELECT p.root pr, s.roots sr FROM elements e
       JOIN projects p ON p.id = e.project_id
       LEFT JOIN scopes s ON s.id = p.scope_id
       WHERE e.eid = ? LIMIT 1`,
    )
    .get(eid) as { pr: string | null; sr: string | null } | undefined;
  const pr = r?.pr?.trim();
  if (!pr) return null;
  if (path.isAbsolute(pr)) return pr;
  let scopeRoots: string[] = [];
  try {
    const parsed = JSON.parse(r?.sr ?? '[]') as unknown;
    if (Array.isArray(parsed)) scopeRoots = parsed.filter((x): x is string => typeof x === 'string');
  } catch {
    scopeRoots = [];
  }
  return scopeRoots[0] ? path.resolve(scopeRoots[0], pr) : null;
}

export interface ElementFile {
  /** 文件绝对路径 */
  abs: string;
  /** 元素在当前文件里的行范围（1-based，闭区间；无 loc 时退化成全文） */
  start: number;
  end: number;
  lines: string[];
}

/** 取一个代码元素**当前**的文件内容与行范围；读不到返回 null。 */
export function elementFileOf(db: SqliteDatabase, eid: number): ElementFile | null {
  const loc = db.prepare('SELECT path, start_line, end_line FROM code_locations WHERE eid = ? LIMIT 1').get(eid) as
    | { path: string; start_line: number; end_line: number }
    | undefined;
  const rel = loc?.path ?? (db.prepare("SELECT json_extract(value,'$') v FROM element_fields WHERE eid = ? AND key = 'file'").get(eid) as { v: string } | undefined)?.v;
  if (!rel) return null;
  const root = projectRootOf(db, eid);
  if (!root) return null;
  const abs = path.join(root, rel);
  const lines = readLinesCached(abs);
  if (!lines) return null;
  return {
    abs,
    start: loc?.start_line ?? 1,
    end: Math.min(lines.length, loc?.end_line ?? lines.length),
    lines,
  };
}
