/**
 * 项目树（2026-10-22 用户定）：
 *   1. 项目是**目录**，不是元素堆：A、B 两个项目各自独立，元素归属（project_id）绝不混；
 *   2. 扫描父目录时**跳过已登记的子项目**（原来扫过的部分不再扫）；
 *   3. 人工可以把 A、B 合并成 C：C 是个**目录节点**（不搬元素），关系写成 `contains`；
 *   4. 代码散在多个目录（如插件落在 tools/ 与 plugins/ 两处）时，靠人调 `parent`/`note` 修正。
 *
 * 这一层只改 projects 表与项目元素之间的边，**不动任何 code_symbol/code_module 的 eid**。
 */

import path from 'node:path';
import type { SqliteDatabase } from '../store/sqlite.js';
import { appendEvent, nowIso, runBatch } from '../store/db.js';
import { ElementService, type Result } from './elements.js';
import { resolveProject } from '../code/scope.js';
import { extractProject, type ExtractStats } from '../code/extract.js';

export interface ProjectNode {
  id: number;
  name: string;
  root: string;
  absRoot: string;
  kind: string | null;
  parentId: number | null;
  note: string | null;
  elements: number;
  modules: number;
  lastIndexed: string | null;
  children: ProjectNode[];
}

interface ProjectRowLite {
  id: number;
  name: string;
  root: string;
  parent_id: number | null;
  note: string | null;
  kind: string | null;
  scope_id: number | null;
  scope_root: string | null;
}

function rows(db: SqliteDatabase): ProjectRowLite[] {
  return db
    .prepare(
      `SELECT p.id, p.name, p.root, p.parent_id, p.note, p.kind, p.scope_id,
              (SELECT roots FROM scopes s WHERE s.id = p.scope_id) scope_root
       FROM projects p ORDER BY p.name`,
    )
    .all() as ProjectRowLite[];
}

function absRoot(r: ProjectRowLite): string {
  if (!r.root) return '';
  let base = process.cwd();
  try {
    const roots = r.scope_root ? (JSON.parse(r.scope_root) as string[]) : [];
    if (roots[0]) base = roots[0]!;
  } catch {
    /* 忽略坏 roots */
  }
  return path.isAbsolute(r.root) ? path.normalize(r.root) : path.resolve(base, r.root);
}

/** 所有项目（扁平），带元素/模块计数与最近抽取时间。
 *  kind='collection' 是「集合项目」：没有目录，计数＝所有后代项目之和（项目＝想看到哪些集合）。 */
export function listProjects(db: SqliteDatabase): ProjectNode[] {
  const rs = rows(db);
  const counts = new Map<number, { elements: number; modules: number }>();
  for (const c of db
    .prepare(
      `SELECT project_id, COUNT(*) c,
              SUM(CASE WHEN type = 'code_module' THEN 1 ELSE 0 END) m
       FROM elements WHERE deleted_at IS NULL AND eid NOT IN (SELECT eid FROM element_tombstones)
         AND project_id IS NOT NULL GROUP BY project_id`,
    )
    .all() as Array<{ project_id: number; c: number; m: number }>) {
    counts.set(c.project_id, { elements: c.c, modules: c.m });
  }
  const childrenOf = new Map<number, number[]>();
  for (const r of rs) {
    if (r.parent_id == null) continue;
    if (!childrenOf.has(r.parent_id)) childrenOf.set(r.parent_id, []);
    childrenOf.get(r.parent_id)!.push(r.id);
  }
  const descendants = (id: number): number[] => {
    const out: number[] = [];
    const stack = [...(childrenOf.get(id) ?? [])];
    while (stack.length) {
      const cur = stack.pop()!;
      out.push(cur);
      stack.push(...(childrenOf.get(cur) ?? []));
    }
    return out;
  };
  const last = new Map<number, string>();
  for (const r of rs) {
    const abs = absRoot(r);
    if (!abs) continue;
    const row = db
      .prepare('SELECT MAX(indexed_at) at FROM sync_state WHERE path LIKE ?')
      .get(abs.replace(/\\/g, '\\') + '%') as { at: string | null } | undefined;
    if (row?.at) last.set(r.id, row.at);
  }
  const own = (id: number) => counts.get(id) ?? { elements: 0, modules: 0 };
  return rs.map((r) => {
    const isCollection = r.kind === 'collection';
    const ids = isCollection ? descendants(r.id) : [];
    const agg = isCollection
      ? ids.reduce((a, id) => ({ elements: a.elements + own(id).elements, modules: a.modules + own(id).modules }), own(r.id))
      : own(r.id);
    const childTimes = isCollection ? ids.map((id) => last.get(id)).filter((x): x is string => !!x).sort() : [];
    return {
      id: r.id,
      name: r.name,
      root: r.root,
      absRoot: absRoot(r),
      kind: r.kind,
      parentId: r.parent_id,
      note: r.note,
      elements: agg.elements,
      modules: agg.modules,
      lastIndexed: isCollection ? (childTimes[childTimes.length - 1] ?? null) : (last.get(r.id) ?? null),
      children: [],
    };
  });
}

/** 按仓库根认项目：取包含该目录的最深一层（dsh-CodeMap-MCP 优先于 dsh-workspace）。 */
export function projectIdForRoot(db: SqliteDatabase, root: string): number | null {
  const norm = (s: string): string => s.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  const target = norm(path.resolve(root));
  let best: { id: number; len: number } | null = null;
  for (const p of listProjects(db)) {
    const abs = norm(p.absRoot || '');
    if (!abs) continue;
    if (target === abs || target.startsWith(abs + '/')) {
      if (!best || abs.length > best.len) best = { id: p.id, len: abs.length };
    }
  }
  return best?.id ?? null;
}

/** 树：parent_id 成树；没有父的当根 */
export function projectTree(db: SqliteDatabase): ProjectNode[] {
  const flat = listProjects(db);
  const byId = new Map(flat.map((p) => [p.id, p]));
  const roots: ProjectNode[] = [];
  for (const p of flat) {
    const parent = p.parentId != null ? byId.get(p.parentId) : null;
    if (parent) parent.children.push(p);
    else roots.push(p);
  }
  const sortDeep = (list: ProjectNode[]): void => {
    list.sort((a, b) => (a.children.length === b.children.length ? a.name.localeCompare(b.name) : b.children.length - a.children.length));
    for (const n of list) sortDeep(n.children);
  };
  sortDeep(roots);
  return roots;
}

/** 两个绝对路径的公共祖先（合并节点 C 的目录） */
export function commonAncestor(dirs: string[]): string {
  if (!dirs.length) return process.cwd();
  const parts = dirs.map((d) => path.normalize(d).split(path.sep));
  const first = parts[0]!;
  let i = 0;
  while (i < first.length && parts.every((p) => p[i] === first[i])) i++;
  const out = first.slice(0, i).join(path.sep);
  return out || first[0] || process.cwd();
}

function ensureProjectElement(svc: ElementService, name: string, summary: string): number | null {
  const r = svc.upsert({ type: 'project', ref: `project:${name}`, name, summary, authorKind: 'agent', fields: {} });
  return r.ok ? r.data.eid : null;
}

function wouldCycle(db: SqliteDatabase, parentId: number, childId: number): boolean {
  let cur: number | null = parentId;
  const seen = new Set<number>();
  while (cur != null && !seen.has(cur)) {
    if (cur === childId) return true;
    seen.add(cur);
    const row = db.prepare('SELECT parent_id FROM projects WHERE id = ?').get(cur) as { parent_id: number | null } | undefined;
    cur = row?.parent_id ?? null;
  }
  return false;
}

/**
 * 合并：把若干项目挂到一个（新的或已有的）父项目下。
 * 只写 parent_id 与 project 元素之间的 `contains` 边——子项目的元素 eid/归属保持不变。
 */
export function mergeProjects(
  db: SqliteDatabase,
  svc: ElementService,
  input: { name: string; sources: string[]; note?: string; root?: string },
): Result<{ name: string; parentEid: number | null; children: string[] }> {
  const all = rows(db);
  const byName = new Map(all.map((r) => [r.name, r]));
  const sources = [...new Set(input.sources.map((s) => s.trim()).filter(Boolean))];
  if (sources.length < 2) return { ok: false, reason: 'need_two_sources', hint: '合并至少要两个项目（--from A,B）' };
  for (const s of sources) if (!byName.has(s)) return { ok: false, reason: 'not_found', hint: `没有项目 ${s}` };
  if (input.name && sources.includes(input.name)) return { ok: false, reason: 'bad_name', hint: '父项目名不能和子项目同名' };

  const srcRows = sources.map((s) => byName.get(s)!);
  const parentAbs = input.root
    ? path.resolve(input.root)
    : commonAncestor(srcRows.map((r) => absRoot(r)));
  const scopeId = srcRows[0]?.scope_id ?? null;
  let base = process.cwd();
  try {
    const roots = srcRows[0]?.scope_root ? (JSON.parse(srcRows[0]!.scope_root!) as string[]) : [];
    if (roots[0]) base = roots[0]!;
  } catch {
    /* ignore */
  }
  const relRoot = path.isAbsolute(parentAbs) ? path.relative(base, parentAbs) || '.' : parentAbs;

  const at = nowIso();
  const existing = byName.get(input.name);
  let parentId: number;
  if (existing) {
    parentId = existing.id;
    db.prepare("UPDATE projects SET kind = 'merged', root = ?, note = COALESCE(?, note) WHERE id = ?").run(relRoot, input.note ?? null, parentId);
  } else {
    const r = db
      .prepare("INSERT INTO projects (scope_id, name, root, kind, read_only, created_at, note) VALUES (?, ?, ?, 'merged', 0, ?, ?)")
      .run(scopeId, input.name, relRoot, at, input.note ?? null);
    parentId = Number(r.lastInsertRowid);
  }

  for (const s of srcRows) {
    if (s.id === parentId) return { ok: false, reason: 'bad_name', hint: '父项目不能挂在自己下面' };
    if (wouldCycle(db, parentId, s.id)) return { ok: false, reason: 'cycle', hint: `${s.name} 是 ${input.name} 的祖先，合并会成环` };
    db.prepare('UPDATE projects SET parent_id = ? WHERE id = ?').run(parentId, s.id);
  }

  const label = `合并项目：${input.name}（含 ${sources.join(' + ')}）`;
  const parentEid = ensureProjectElement(svc, input.name, label);
  if (parentEid) {
    for (const s of sources) {
      const childEid = ensureProjectElement(svc, s, `代码项目 ${s}`);
      if (childEid) svc.link({ src: parentEid, dst: childEid, kind: 'contains', provenance: 'manual', note: `项目合并：${input.name} 包含 ${s}`, author: 'user', authorKind: 'human' });
    }
  }
  appendEvent(db, 'project.merged', { name: input.name, sources, root: relRoot });
  return { ok: true, data: { name: input.name, parentEid, children: sources } };
}

/** 人工纠正父子关系：把 child 挂到 parent 下（parent=null 表示提升为根） */
export function setProjectParent(
  db: SqliteDatabase,
  svc: ElementService,
  child: string,
  parent: string | null,
): Result<{ child: string; parent: string | null }> {
  const all = rows(db);
  const c = all.find((r) => r.name === child);
  if (!c) return { ok: false, reason: 'not_found', hint: `没有项目 ${child}` };
  if (!parent) {
    db.prepare('UPDATE projects SET parent_id = NULL WHERE id = ?').run(c.id);
    appendEvent(db, 'project.detached', { child });
    return { ok: true, data: { child, parent: null } };
  }
  const p = all.find((r) => r.name === parent);
  if (!p) return { ok: false, reason: 'not_found', hint: `没有父项目 ${parent}` };
  if (wouldCycle(db, p.id, c.id)) return { ok: false, reason: 'cycle', hint: '会成环' };
  db.prepare('UPDATE projects SET parent_id = ? WHERE id = ?').run(p.id, c.id);
  const pEid = ensureProjectElement(svc, p.name, `合并项目：${p.name}`);
  const cEid = ensureProjectElement(svc, c.name, `代码项目 ${c.name}`);
  if (pEid && cEid) svc.link({ src: pEid, dst: cEid, kind: 'contains', provenance: 'manual', note: `人工调整：${c.name} 归到 ${p.name}`, author: 'agent', authorKind: 'agent' });
  appendEvent(db, 'project.reparented', { child, parent });
  return { ok: true, data: { child, parent } };
}

/**
 * 人工登记一个新项目目录（可以是 scope 根之外的绝对路径，如本机 skill 目录）。
 * collection=true 时建「集合项目」：没有目录，只作为若干子项目的集合体（项目＝想看到哪些集合）。
 * --under 时同时挂父级并写 manual contains 边。
 */
export function addProject(
  db: SqliteDatabase,
  svc: ElementService,
  input: { name: string; root?: string; parent?: string | null; note?: string; summary?: string; collection?: boolean },
): Result<{ name: string; root: string; parent: string | null; collection: boolean }> {
  const name = input.name.trim();
  if (!name) return { ok: false, reason: 'bad_name', hint: '项目名不能为空' };
  const isCollection = !!input.collection;
  if (!isCollection && !input.root) return { ok: false, reason: 'bad_root', hint: '必须给 --root 目录（或用 --collection 建集合项目）' };
  const all = rows(db);
  if (all.some((r) => r.name === name)) return { ok: false, reason: 'exists', hint: `项目 ${name} 已存在` };
  const parent = input.parent ? all.find((r) => r.name === input.parent) : undefined;
  if (input.parent && !parent) return { ok: false, reason: 'not_found', hint: `没有父项目 ${input.parent}` };
  const abs = isCollection ? '' : path.resolve(input.root!);
  const scopeId = parent?.scope_id ?? ((db.prepare('SELECT id FROM scopes ORDER BY id LIMIT 1').get() as { id: number } | undefined)?.id ?? null);
  const at = nowIso();
  const r = db
    .prepare('INSERT INTO projects (scope_id, name, root, kind, parent_id, note, read_only, created_at) VALUES (?, ?, ?, ?, ?, ?, 0, ?)')
    .run(scopeId, name, abs, isCollection ? 'collection' : 'dir', parent?.id ?? null, input.note ?? null, at);
  const id = Number(r.lastInsertRowid);
  const eid = ensureProjectElement(svc, name, input.summary ?? (isCollection ? `集合项目：${name}` : `代码项目 ${name}`));
  if (eid && parent) {
    const parentEid = ensureProjectElement(svc, parent.name, `代码项目 ${parent.name}`);
    if (parentEid) {
      svc.link({
        src: parentEid,
        dst: eid,
        kind: 'contains',
        provenance: 'manual',
        note: `人工登记并归到 ${parent.name}`,
        author: 'agent',
        authorKind: 'agent',
      });
    }
  }
  appendEvent(db, 'project.added', { id, name, root: abs, kind: isCollection ? 'collection' : 'dir', parent: parent?.name ?? null });
  return { ok: true, data: { name, root: abs, parent: parent?.name ?? null, collection: isCollection } };
}

/** 按需扫描（懒刷新）：增量抽取一个已登记项目；不扫描已登记的子项目（extract 内部已保证） */
export function scanProject(
  db: SqliteDatabase,
  svc: ElementService,
  opts: { scope?: string; project: string; force?: boolean },
): Result<ExtractStats & { project: string; root: string }> {
  // 集合项目没有目录：不能扫描；2D 由 graphData 递归聚合子项目
  const meta = db.prepare('SELECT kind FROM projects WHERE name = ? ORDER BY id LIMIT 1').get(opts.project) as
    | { kind: string | null }
    | undefined;
  if (meta?.kind === 'collection') {
    return { ok: false, reason: 'collection', hint: '集合项目没有目录，不能扫描；直接打开 2D 看子项目聚合' };
  }
  // 没给 scope 时按项目名反查它所属的 scope——不能落到 resolveProject 的 cwd 兜底上
  let scope = opts.scope;
  if (!scope) {
    const row = db
      .prepare('SELECT s.name scope FROM projects p LEFT JOIN scopes s ON s.id = p.scope_id WHERE p.name = ? LIMIT 1')
      .get(opts.project) as { scope: string | null } | undefined;
    if (!row) return { ok: false, reason: 'not_found', hint: `没有项目 ${opts.project}（先 codemap scope add 或 project merge）` };
    scope = row.scope ?? undefined;
  }
  const target = resolveProject(db, { scope, project: opts.project });
  if (!target) return { ok: false, reason: 'not_found', hint: `没有项目 ${opts.project}（先 codemap scope add 或 project merge）` };
  const stats = runBatch(db, 'scan', { project: target.name, root: target.root }, () =>
    extractProject(svc, db, target.name, target.root, { force: opts.force, excludes: target.excludes }),
  );
  appendEvent(db, 'project.scanned', { project: target.name, files: stats.files, parsed: stats.parsed });
  return { ok: true, data: { ...stats, project: target.name, root: target.root } };
}
