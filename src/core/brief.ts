/** 开工四件套：命令/端口、目录骨架、红线、健康提示——一次调用 ≤1200 字。 */

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { SqliteDatabase } from '../store/sqlite.js';
import { nowIso } from '../store/db.js';
import { stateData } from './overview.js';
import { selfCheckData } from './selfcheck.js';
import { parseCtlAnnotations, readRegistryAt } from './shell.js';

export interface Runbook {
  source: 'field' | 'auto' | 'none';
  build?: string;
  test?: string[];
  ui?: string;
  mcp?: string;
  node?: string;
  port?: number;
}

export interface BriefProject {
  eid: number | null;
  name: string;
  root: string;
  elements: number;
  depth: number;
  current: boolean;
}

export interface BriefData {
  project: { eid: number; name: string; ref: string } | null;
  generatedAt: string;
  runbook: Runbook;
  entrypoints: Array<{ path: string; role: string }>;
  shape: { elements: number; fields: number; modules: number; symbols: number; edges: number };
  /** 库内约束分级：L1 事故 / L2 自动 / L2 推断 / 声明 */
  constraints: { l1: number; auto: number; infer: number; declared: number };
  /** 申报外壳（登记表制 v2）纳管面：几个文件、几条生效 @ctl——开工第一眼就要知道 `@ctl:` 不是普通注释 */
  shell: { files: number; annotations: number } | null;
  /** 当前项目所属 scope 与该 scope 下的项目树（E-2474：AI 要知道库里有哪些项目、按名字切换） */
  scope: { name: string } | null;
  projects: BriefProject[];
  state: { done: number; partial: number; missing: number };
  red: Array<{ eid: number; name: string }>;
  yellow: Array<{ eid: number; name: string }>;
  hot: string[];
  lastCommit: string | null;
  lastExtract: string | null;
  fresh: { behind: boolean; newerFiles: number; checked: boolean };
  warn: string[];
}

const DEFAULT_PORT = 43130;

function readJsonField(db: SqliteDatabase, eid: number, key: string): unknown {
  const r = db.prepare('SELECT value FROM element_fields WHERE eid = ? AND key = ?').get(eid, key) as
    | { value: string }
    | undefined;
  if (!r) return null;
  try {
    return JSON.parse(r.value) as unknown;
  } catch {
    return r.value;
  }
}

interface Pkg {
  scripts?: Record<string, string>;
}

/** runbook 字段缺省时，从 package.json 的 scripts 自动推一版（只读一次，不缓存失效问题） */
function runbookFromPackage(root: string): Runbook {
  const pkgPath = path.join(root, 'package.json');
  if (!existsSync(pkgPath)) return { source: 'none' };
  let pkg: Pkg = {};
  try {
    pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as Pkg;
  } catch {
    return { source: 'none' };
  }
  const scripts = pkg.scripts ?? {};
  const tests = Object.keys(scripts)
    .filter((k) => /smoke|^test/.test(k))
    .sort()
    .map((k) => `npm run ${k}`);
  if (existsSync(path.join(root, 'test', 'extract-smoke.mjs'))) tests.push('node test/extract-smoke.mjs');
  return {
    source: 'auto',
    build: scripts.build ? 'npm run build' : undefined,
    test: tests.length ? tests : undefined,
    ui: scripts.ui ? 'npm run ui' : undefined,
    mcp: 'stdio MCP：任何 MCP 客户端（DSH / WorkBuddy / Claude Code…）各拉起一个子进程，按客户端分进程；改 dist 后 kill 子进程即重连',
    node: process.execPath,
    port: DEFAULT_PORT,
  };
}

function normaliseRunbook(raw: unknown, root: string): Runbook {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const o = raw as Record<string, unknown>;
    const ui = o.ui as Record<string, unknown> | string | undefined;
    return {
      source: 'field',
      build: typeof o.build === 'string' ? o.build : undefined,
      test: Array.isArray(o.test) ? o.test.map(String) : undefined,
      ui:
        typeof ui === 'string'
          ? ui
          : ui && typeof ui === 'object'
            ? `${String(ui.cmd ?? '')}${ui.port ? ` → :${String(ui.port)}` : ''}`
            : undefined,
      mcp:
        typeof o.mcp === 'string'
          ? o.mcp
          : o.mcp && typeof o.mcp === 'object'
            ? `${String((o.mcp as Record<string, unknown>).owner ?? '')} ${String((o.mcp as Record<string, unknown>).transport ?? '')}${(o.mcp as Record<string, unknown>).note ? `（${String((o.mcp as Record<string, unknown>).note)}）` : ''}`.trim()
            : undefined,
      node: typeof o.node === 'string' ? o.node : process.execPath,
      port: typeof o.port === 'number' ? o.port : ui && typeof ui === 'object' && typeof ui.port === 'number' ? ui.port : DEFAULT_PORT,
    };
  }
  return runbookFromPackage(root);
}

let gitCache: { at: number; text: string | null } | null = null;

function lastCommit(root: string): string | null {
  const now = Date.now();
  if (gitCache && now - gitCache.at < 10_000) return gitCache.text;
  let text: string | null = null;
  try {
    text = execFileSync('git', ['-C', root, 'log', '-1', '--format=%h %ad %s', '--date=format:%m-%d %H:%M'], {
      encoding: 'utf8',
      timeout: 400,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (!text) text = null;
  } catch {
    text = null;
  }
  gitCache = { at: now, text };
  return text;
}

export function briefData(db: SqliteDatabase, root: string): BriefData {
  const one = <T,>(sql: string, ...p: unknown[]): T => db.prepare(sql).get(...p) as T;
  const projectName = path.basename(root);
  const proj = one<{ eid: number; name: string; ref: string } | undefined>(
    "SELECT eid, name, ref FROM elements WHERE deleted_at IS NULL AND (ref = ? OR (type = 'project' AND name = ?)) ORDER BY eid LIMIT 1",
    `project:${projectName}`,
    projectName,
  );
  const runbook = normaliseRunbook(proj ? readJsonField(db, proj.eid, 'runbook') : null, root);
  const entryRaw = proj ? readJsonField(db, proj.eid, 'entrypoints') : null;
  const entrypoints = Array.isArray(entryRaw)
    ? entryRaw
        .filter((x): x is Record<string, unknown> => !!x && typeof x === 'object')
        .map((x) => ({ path: String(x.path ?? ''), role: String(x.role ?? '') }))
        .filter((x) => x.path)
        .slice(0, 6)
    : [];

  const shape = {
    elements: one<{ c: number }>('SELECT COUNT(*) c FROM elements WHERE deleted_at IS NULL').c,
    fields: one<{ c: number }>('SELECT COUNT(*) c FROM element_fields').c,
    modules: one<{ c: number }>("SELECT COUNT(*) c FROM elements WHERE type = 'code_module' AND deleted_at IS NULL").c,
    symbols: one<{ c: number }>("SELECT COUNT(*) c FROM elements WHERE type = 'code_symbol' AND deleted_at IS NULL").c,
    edges: one<{ c: number }>('SELECT COUNT(*) c FROM relations').c,
  };

  const cons = one<{ l1: number | null; auto: number | null; infer: number | null; declared: number | null }>(
    `SELECT
       SUM(CASE WHEN (SELECT json_extract(value,'$') FROM element_fields WHERE eid=e.eid AND key='tier')='bugfix' THEN 1 ELSE 0 END) l1,
       SUM(CASE WHEN (SELECT json_extract(value,'$') FROM element_fields WHERE eid=e.eid AND key='basis')='infer' THEN 1 ELSE 0 END) infer,
       SUM(CASE WHEN COALESCE((SELECT json_extract(value,'$') FROM element_fields WHERE eid=e.eid AND key='tier'),'auto')='auto'
                 AND COALESCE((SELECT json_extract(value,'$') FROM element_fields WHERE eid=e.eid AND key='basis'),'') NOT IN ('infer','declared') THEN 1 ELSE 0 END) auto,
       SUM(CASE WHEN (SELECT json_extract(value,'$') FROM element_fields WHERE eid=e.eid AND key='basis')='declared' THEN 1 ELSE 0 END) declared
     FROM elements e
     WHERE e.type='constraint' AND e.deleted_at IS NULL AND e.state != 'missing'`,
  );
  const constraints = {
    l1: cons?.l1 ?? 0,
    auto: cons?.auto ?? 0,
    infer: cons?.infer ?? 0,
    declared: cons?.declared ?? 0,
  };

  /**
   * 开工面的"协议告知"（2026-10-27 用户加）：AI 会话开头第一个调用就是 brief，
   * 这里不写清"代码里 `@ctl:` 前缀＝机器对账的硬约束、查详情用 shell_why"，
   * 后面壳运作得再好，进来的人也会把那行注释当散文忽略。
   */
  const reg = readRegistryAt(root);
  let shellFiles = 0;
  let shellAnn = 0;
  if (reg) {
    for (const e of reg.entries) {
      try {
        const t = readFileSync(path.join(reg.dir, e.path), 'utf8');
        const n = parseCtlAnnotations(t).filter((a) => /^M\d{2}$/.test(a.model)).length;
        if (n > 0) shellFiles++;
        shellAnn += n;
      } catch {
        /* 文件被删＝不计，dangling 由 shell list 报 */
      }
    }
  }

  // scope 与项目树：当前项目所属 scope；找不到时（如临时目录）仅当库里只有一个 scope 才回退
  const scopeHit = one<{ id: number; name: string } | undefined>(
    `SELECT s.id, s.name FROM projects p JOIN scopes s ON s.id = p.scope_id
     WHERE p.name = ? ORDER BY p.id LIMIT 1`,
    projectName,
  );
  let scopeRow: { id: number; name: string } | undefined = scopeHit;
  if (!scopeRow) {
    const allScopes = db.prepare('SELECT id, name FROM scopes ORDER BY id').all() as Array<{ id: number; name: string }>;
    if (allScopes.length === 1) scopeRow = allScopes[0];
  }
  const projects: BriefProject[] = [];
  if (scopeRow) {
    const prs = db
      .prepare('SELECT p.id, p.name, p.root, p.parent_id FROM projects p WHERE p.scope_id = ? ORDER BY p.name')
      .all(scopeRow.id) as Array<{ id: number; name: string; root: string; parent_id: number | null }>;
    const counts = new Map<number, number>();
    for (const c of db
      .prepare(
        `SELECT project_id, COUNT(*) c FROM elements
         WHERE deleted_at IS NULL AND project_id IS NOT NULL GROUP BY project_id`,
      )
      .all() as Array<{ project_id: number; c: number }>) {
      counts.set(c.project_id, c.c);
    }
    const eids = new Map<string, number>();
    for (const e of db
      .prepare("SELECT eid, name FROM elements WHERE type = 'project' AND deleted_at IS NULL")
      .all() as Array<{ eid: number; name: string }>) {
      eids.set(e.name, e.eid);
    }
    const known = new Set(prs.map((p) => p.id));
    const byParent = new Map<number | null, typeof prs>();
    for (const p of prs) {
      const parentId = p.parent_id != null && known.has(p.parent_id) ? p.parent_id : null;
      const list = byParent.get(parentId) ?? [];
      list.push(p);
      byParent.set(parentId, list);
    }
    const walk = (parentId: number | null, depth: number): void => {
      for (const p of byParent.get(parentId) ?? []) {
        projects.push({
          eid: eids.get(p.name) ?? null,
          name: p.name,
          root: p.root,
          elements: counts.get(p.id) ?? 0,
          depth,
          current: p.name === projectName,
        });
        walk(p.id, depth + 1);
      }
    };
    walk(null, 0);
  }

  const st = stateData(db, projectName, 0);
  const red = st.red.map((r) => ({ eid: r.eid, name: r.name }));
  const yellow = st.yellow.map((r) => ({ eid: r.eid, name: r.name }));

  const hotModules = db
    .prepare(
      `SELECT e.name, json_array_length(f.value) n
       FROM elements e JOIN element_fields f ON f.eid = e.eid AND f.key = 'files'
       WHERE e.type = 'code_module' AND e.deleted_at IS NULL
       ORDER BY n DESC, e.name LIMIT 4`,
    )
    .all() as Array<{ name: string; n: number }>;
  const hot = [...new Set([...entrypoints.map((e) => e.path), ...hotModules.map((m) => m.name)])].slice(0, 5);

  const sc = selfCheckData(db, root);
  const warn: string[] = [];
  if (sc.freshness.checked && sc.freshness.behind) {
    warn.push(`dist 落后 src（${sc.freshness.newerFiles} 个 .ts 未编译）→ npm run build`);
  }
  if (sc.history.total > 20 && sc.history.ratio > 0.05) {
    warn.push(`历史同值 ${Math.round(sc.history.ratio * 100)}%（查询已按 before<>after 过滤）`);
  }
  if (sc.integrity.danglingEdges > 0) warn.push(`悬空边 ${sc.integrity.danglingEdges}`);
  if (sc.integrity.staleFields > 0) warn.push(`stale 字段 ${sc.integrity.staleFields}`);
  if (sc.integrity.unownedCode > 0) warn.push(`无归属代码元素 ${sc.integrity.unownedCode}（project_id 空）`);
  if (runbook.source !== 'field') warn.push('runbook 未字段化（auto 回退 package.json）');

  return {
    project: proj ? { eid: proj.eid, name: proj.name, ref: proj.ref } : null,
    generatedAt: nowIso(),
    runbook,
    entrypoints,
    shape,
    constraints,
    shell: reg ? { files: shellFiles, annotations: shellAnn } : null,
    scope: scopeRow ? { name: scopeRow.name } : null,
    projects,
    state: { done: st.status.done ?? 0, partial: st.status.partial ?? 0, missing: st.status.missing ?? 0 },
    red,
    yellow,
    hot,
    lastCommit: lastCommit(root),
    lastExtract: sc.last.extractAt,
    fresh: { behind: sc.freshness.behind, newerFiles: sc.freshness.newerFiles, checked: sc.freshness.checked },
    warn,
  };
}
