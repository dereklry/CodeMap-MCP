/** Scope：范围先于抽取（R16）。存 scopes/projects 两表；CLI 只做最小操作。 */

import path from 'node:path';
import type { SqliteDatabase } from '../store/sqlite.js';
import { nowIso } from '../store/db.js';

export interface ScopeInput {
  name: string;
  roots: string[];
  excludes?: string[];
  langs?: string[];
  projects: Array<{ name: string; root: string; readOnly?: boolean }>;
}

export interface ProjectRow {
  id: number;
  scope_id: number | null;
  name: string;
  root: string;
  read_only: number;
}

export function saveScope(db: SqliteDatabase, s: ScopeInput): void {
  const at = nowIso();
  db.prepare(
    `INSERT INTO scopes (name, roots, excludes, langs, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(name) DO UPDATE SET roots=excluded.roots, excludes=excluded.excludes,
       langs=excluded.langs, updated_at=excluded.updated_at`,
  ).run(s.name, JSON.stringify(s.roots), JSON.stringify(s.excludes ?? []), JSON.stringify(s.langs ?? ['typescript', 'javascript']), at, at);
  const scope = db.prepare('SELECT id FROM scopes WHERE name = ?').get(s.name) as { id: number };
  // 2026-10-22 修：原来是「整批删掉再插」，会把 projects.id 换掉 ⇒ 已有元素的 project_id 悬空
  // （code_map 就解析不出绝对路径）。改成按名字 upsert，只删本次不再列出的项目。
  // 2026-10-23 补：目录在 scope 根之外的（project add 登记的 skill 类外挂目录）不删——
  // 重跑 scope add 不该顺手抹掉外挂项目与它的 doc 元素归属。
  const existing = db.prepare('SELECT id, name, root, kind FROM projects WHERE scope_id = ?').all(scope.id) as Array<{
    id: number;
    name: string;
    root: string;
    kind: string | null;
  }>;
  const scopeRoots = (s.roots ?? []).map((r) => path.normalize(r));
  const insideScope = (root: string): boolean => {
    if (!root) return false; // 集合项目/无目录项目不属于任何目录范围
    const abs = path.isAbsolute(root) ? path.normalize(root) : path.resolve(scopeRoots[0] ?? process.cwd(), root);
    return scopeRoots.some((r) => abs === r || abs.startsWith(r + path.sep));
  };
  const want = new Set(s.projects.map((p) => p.name));
  for (const e of existing) {
    if (want.has(e.name)) continue;
    if (e.kind === 'collection' || !e.root) continue;
    if (!insideScope(e.root)) continue;
    // 先断开子项目（可能是 scope 根外的外挂项目/被保留的节点），否则 parent_id 外键会拒绝删除
    db.prepare('UPDATE projects SET parent_id = NULL WHERE parent_id = ?').run(e.id);
    db.prepare('DELETE FROM projects WHERE id = ?').run(e.id);
  }
  const ins = db.prepare(
    'INSERT INTO projects (scope_id, name, root, kind, read_only, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  );
  for (const p of s.projects) {
    const cur = existing.find((e) => e.name === p.name);
    if (cur) {
      db.prepare('UPDATE projects SET root = ?, read_only = ? WHERE id = ?').run(p.root, p.readOnly ? 1 : 0, cur.id);
    } else {
      ins.run(scope.id, p.name, p.root, 'dir', p.readOnly ? 1 : 0, at);
    }
  }
}

export function listScopes(db: SqliteDatabase): Array<{ name: string; roots: string[]; projects: number }> {
  const rows = db.prepare('SELECT id, name, roots FROM scopes ORDER BY name').all() as Array<{
    id: number;
    name: string;
    roots: string;
  }>;
  return rows.map((r) => ({
    name: r.name,
    roots: safeJson(r.roots) ?? [],
    projects: (db.prepare('SELECT COUNT(*) c FROM projects WHERE scope_id = ?').get(r.id) as { c: number }).c,
  }));
}

export function getScope(
  db: SqliteDatabase,
  name: string,
): { scope: { id: number; name: string; roots: string[]; excludes: string[]; langs: string[] }; projects: ProjectRow[] } | null {
  const s = db.prepare('SELECT id, name, roots, excludes, langs FROM scopes WHERE name = ?').get(name) as
    | { id: number; name: string; roots: string; excludes: string; langs: string }
    | undefined;
  if (!s) return null;
  const projects = db.prepare('SELECT * FROM projects WHERE scope_id = ? ORDER BY name').all(s.id) as ProjectRow[];
  const roots = safeJson<string[]>(s.roots) ?? [];
  return {
    scope: { id: s.id, name: s.name, roots, excludes: safeJson(s.excludes) ?? [], langs: safeJson(s.langs) ?? [] },
    projects,
  };
}

/** 解析一个项目根：默认取 scope 的第一个项目；也可按名字挑。 */
export function resolveProject(
  db: SqliteDatabase,
  opts: { scope?: string; project?: string },
): { root: string; name: string; excludes: string[] } | null {
  if (!opts.scope) {
    return { root: process.cwd(), name: path.basename(process.cwd()), excludes: [] };
  }
  const got = getScope(db, opts.scope);
  if (!got) return null;
  const p = opts.project ? got.projects.find((x) => x.name === opts.project) : got.projects[0];
  if (!p) return null;
  if (!p.root) return null; // 集合项目没有目录，不能抽取
  // 项目 root 若为相对路径，相对 scope 的根解析（不是相对 cwd）
  const base = got.scope.roots[0] ?? process.cwd();
  const root = path.isAbsolute(p.root) ? p.root : path.resolve(base, p.root);
  return { root, name: p.name, excludes: got.scope.excludes };
}

function safeJson<T>(s: string | null): T | null {
  if (!s) return null;
  try {
    return JSON.parse(s) as T;
  } catch {
    return null;
  }
}
