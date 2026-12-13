/**
 * code_map：从「任务句 / E-号」落到「哪几个文件、哪几行」。
 *
 * 目标是**别的代码项目**（archify / Understand Anything 的对手面），不是只看本仓：
 * 候选全部来自元素库里的 code_symbol / code_module，按 project 过滤，路径用
 * scopes.roots + projects.root 解析成绝对路径，AI 拿到就能直接 read。
 *
 * 排序是确定性的（不调模型）：
 *   符号名精确 6 ／ 符号名包含 4 ／ 文件名包含 3 ／ 模块名或模块 files 命中 2
 *   ＋ 被引用次数（入度）加权 ＋ 本仓/外部项目同权（靠 project 参数选）
 * 结果按「文件」聚合，一个文件给 1–3 个符号（带行号），并给一句 why。
 */

import path from 'node:path';
import type { SqliteDatabase } from '../store/sqlite.js';
import { semanticSearch } from './semantic.js';
import { bugfixHintsFor, type BugfixHint } from './bugfix.js';
import { zonesForEids, zoneKey, type ZoneHint } from './shared-zone.js';

export interface WhereSymbol {
  eid: number;
  name: string;
  line: number | null;
  exported: boolean;
  score: number;
}

export interface WhereCandidate {
  project: string | null;
  file: string;
  absPath: string | null;
  module: { eid: number; name: string; summary: string | null } | null;
  score: number;
  symbols: WhereSymbol[];
  why: string[];
  /** L1 事故约束：只给真实 bug 修复（tier=bugfix），自动建议不进 code_map */
  bugfix?: BugfixHint[];
  /** 共享值整体：候选符号落在哪些 zone 里（改前先看到 A+B+e 是一组） */
  zones?: ZoneHint[];
}

export interface WhereData {
  query: string;
  scope: string | null;
  projects: Array<{ name: string; root: string; elements: number }>;
  candidates: WhereCandidate[];
  totalFiles: number;
  hint: string | null;
}

interface SymbolRow {
  eid: number;
  name: string;
  project_id: number | null;
  file: string | null;
  line: number | null;
  exported: number;
  summary: string | null;
}

const clip = (s: string | null | undefined, n: number): string => (s && s.length > n ? s.slice(0, n) + '…' : s ?? '');

/** 任务句切词：空白/标点切开，去停用词，中文保留整段（配合模糊�� LIKE） */
export function tokenize(query: string): string[] {
  const raw = String(query || '').toLowerCase();
  const parts = raw.split(/[\s,，。;；:：、/\\|()（）"'`]+/).filter(Boolean);
  const stop = new Set(['的', '了', '在', '是', '和', '与', '怎么', '哪里', '哪个', '什么', 'the', 'a', 'an', 'of', 'to', 'in', 'is', 'how', 'where', 'what']);
  const out = new Set<string>();
  for (const p of parts) {
    if (p.length < 2 && !/[a-z]/i.test(p)) continue;
    if (stop.has(p)) continue;
    out.add(p);
  }
  return [...out].slice(0, 8);
}

export function resolveRoots(db: SqliteDatabase): {
  scope: string | null;
  byProject: Map<number, { name: string; root: string; abs: string }>;
  projects: Array<{ name: string; root: string; elements: number }>;
} {
  const scopeRow = db.prepare('SELECT id, name, roots FROM scopes ORDER BY id LIMIT 1').get() as
    | { id: number; name: string; roots: string }
    | undefined;
  let scopeRoots: string[] = [];
  if (scopeRow) {
    try {
      scopeRoots = JSON.parse(scopeRow.roots) as string[];
    } catch {
      scopeRoots = [];
    }
  }
  const rows = db.prepare('SELECT id, name, root FROM projects ORDER BY id').all() as Array<{
    id: number;
    name: string;
    root: string;
  }>;
  const byProject = new Map<number, { name: string; root: string; abs: string }>();
  for (const r of rows) {
    const abs = path.isAbsolute(r.root) ? r.root : path.resolve(scopeRoots[0] ?? process.cwd(), r.root);
    byProject.set(r.id, { name: r.name, root: r.root, abs });
  }
  const counts = new Map<number, number>();
  for (const r of db
    .prepare('SELECT project_id, COUNT(*) c FROM elements WHERE deleted_at IS NULL AND project_id IS NOT NULL GROUP BY project_id')
    .all() as Array<{ project_id: number; c: number }>) {
    counts.set(r.project_id, r.c);
  }
  return {
    scope: scopeRow?.name ?? null,
    byProject,
    projects: rows.map((r) => ({ name: r.name, root: byProject.get(r.id)?.abs ?? r.root, elements: counts.get(r.id) ?? 0 })),
  };
}

function symbolsFor(db: SqliteDatabase, projectId: number | null, like: string, limit = 80): SymbolRow[] {
  const sql = `SELECT s.eid, s.name, s.project_id, s.summary,
      MAX(CASE WHEN f.key = 'file' THEN f.value END) file,
      MAX(CASE WHEN f.key = 'line' THEN f.value END) line,
      MAX(CASE WHEN f.key = 'exported' THEN f.value END) exported
    FROM elements s JOIN element_fields f ON f.eid = s.eid
    WHERE s.type = 'code_symbol' AND s.deleted_at IS NULL AND s.state != 'missing'
      ${projectId != null ? 'AND s.project_id = ?' : ''}
      AND (s.name LIKE ? OR f.value LIKE ?)
    GROUP BY s.eid ORDER BY s.eid LIMIT ?`;
  const args: unknown[] = projectId != null ? [projectId, like, like, limit] : [like, like, limit];
  const raw = db.prepare(sql).all(...args) as Array<{
    eid: number;
    name: string;
    project_id: number | null;
    summary: string | null;
    file: string | null;
    line: string | null;
    exported: string | null;
  }>;
  return raw.map((r) => ({
    eid: r.eid,
    name: r.name,
    project_id: r.project_id,
    summary: r.summary,
    file: r.file ? (JSON.parse(r.file) as string) : null,
    line: r.line ? (JSON.parse(r.line) as number) : null,
    exported: r.exported ? (JSON.parse(r.exported) ? 1 : 0) : 0,
  }));
}

function modulesFor(
  db: SqliteDatabase,
  projectId: number | null,
  like: string,
  token: string,
): Array<{
  eid: number;
  name: string;
  summary: string | null;
  project_id: number | null;
  files: string[];
  matchedFiles: string[];
}> {
  const rows = db
    .prepare(
      `SELECT e.eid, e.name, e.summary, e.project_id, f.value files
       FROM elements e JOIN element_fields f ON f.eid = e.eid AND f.key = 'files'
       WHERE e.type = 'code_module' AND e.deleted_at IS NULL
         ${projectId != null ? 'AND e.project_id = ?' : ''}
         AND (e.name LIKE ? OR f.value LIKE ?) LIMIT 20`,
    )
    .all(...(projectId != null ? [projectId, like, like] : [like, like])) as Array<{
    eid: number;
    name: string;
    summary: string | null;
    project_id: number | null;
    files: string;
  }>;
  const out: Array<{
    eid: number;
    name: string;
    summary: string | null;
    project_id: number | null;
    files: string[];
    matchedFiles: string[];
  }> = [];
  for (const r of rows) {
    try {
      const files = JSON.parse(r.files) as string[];
      if (!files.length) continue;
      out.push({
        eid: r.eid,
        name: r.name,
        summary: r.summary,
        project_id: r.project_id,
        files,
        matchedFiles: files.filter((f) => f.toLowerCase().includes(token)),
      });
    } catch {
      /* 忽略坏字段 */
    }
  }
  return out;
}

function inDegree(db: SqliteDatabase, eid: number): number {
  return (db.prepare('SELECT COUNT(*) c FROM relations WHERE dst = ? AND status = ?').get(eid, 'active') as { c: number }).c;
}

function moduleOf(db: SqliteDatabase, symbolEid: number): { eid: number; name: string; summary: string | null } | null {
  const row = db
    .prepare(
      `SELECT e.eid, e.name, e.summary FROM relations r JOIN elements e ON e.eid = r.src
       WHERE r.dst = ? AND r.kind = 'contains' AND e.type = 'code_module' LIMIT 1`,
    )
    .get(symbolEid) as { eid: number; name: string; summary: string | null } | undefined;
  return row ?? null;
}

/**
 * 把 L1 事故约束挂到候选文件上（每文件最多 2 条）。
 * 只查 `tier=bugfix`：自动建议是 L2，不该占"找代码"的上下文。
 */
function attachBugfix(db: SqliteDatabase, candidates: WhereCandidate[]): void {
  if (!candidates.length) return;
  const eids = candidates.flatMap((c) => c.symbols.map((s) => s.eid));
  const hints = bugfixHintsFor(db, eids);
  if (!hints.size) return;
  for (const c of candidates) {
    const found: BugfixHint[] = [];
    const seen = new Set<number>();
    for (const s of c.symbols) {
      for (const h of hints.get(s.eid) ?? []) {
        if (seen.has(h.eid)) continue;
        seen.add(h.eid);
        found.push(h);
        if (found.length >= 2) break;
      }
      if (found.length >= 2) break;
    }
    if (found.length) c.bugfix = found;
  }
}

/**
 * 共享值整体：候选符号落在 zone 里时，带一行"A+B+e 是一组"。
 * 只提示，不拦截；每候选最多 2 个 zone，避免把 code_map 变成规则清单。
 */
function attachZones(db: SqliteDatabase, candidates: WhereCandidate[]): void {
  if (!candidates.length) return;
  const eids = candidates.flatMap((c) => c.symbols.map((s) => s.eid));
  const byEid = zonesForEids(db, eids);
  if (!byEid.size) return;
  for (const c of candidates) {
    const found: ZoneHint[] = [];
    const seen = new Set<string>();
    for (const s of c.symbols) {
      for (const z of byEid.get(s.eid) ?? []) {
        const key = zoneKey(z);
        if (seen.has(key)) continue;
        seen.add(key);
        const participantNames = [
          ...new Set(z.sites.map((x) => (x.symbol === '@top' ? '顶层' : x.symbol)).filter((n) => !!n)),
        ];
        found.push({ ...z, anchorEid: s.eid, participantNames: participantNames.slice(0, 6) });
        if (found.length >= 2) break;
      }
      if (found.length >= 2) break;
    }
    if (found.length) c.zones = found;
  }
}

export function codeMapData(
  db: SqliteDatabase,
  query: string,
  opts: { project?: string; limit?: number; eid?: number } = {},
): WhereData {
  const limit = Math.max(1, Math.min(10, opts.limit ?? 5));
  const roots = resolveRoots(db);

  // E-号入口：直接取该元素自己的 file/line
  if (opts.eid != null) {
    const row = db.prepare('SELECT eid, name, type, project_id FROM elements WHERE eid = ? AND deleted_at IS NULL').get(opts.eid) as
      | { eid: number; name: string; type: string; project_id: number | null }
      | undefined;
    if (!row) return { query, scope: roots.scope, projects: roots.projects, candidates: [], totalFiles: 0, hint: `没有 E-${opts.eid}` };
    const syms = symbolsFor(db, row.project_id, `%${row.name}%`, 10).filter((s) => s.eid === row.eid);
    const cands: WhereCandidate[] = syms
      .filter((s) => s.file)
      .map((s) => ({
        project: row.project_id != null ? roots.byProject.get(row.project_id)?.name ?? null : null,
        file: s.file!,
        absPath: row.project_id != null ? path.join(roots.byProject.get(row.project_id)?.abs ?? '', s.file!) : null,
        module: moduleOf(db, s.eid),
        score: 99,
        symbols: [{ eid: s.eid, name: s.name, line: s.line, exported: !!s.exported, score: 99 }],
        why: ['由 E-号直接指定'],
      }));
    attachBugfix(db, cands);
    attachZones(db, cands);
    return {
      query: `E-${opts.eid}`,
      scope: roots.scope,
      projects: roots.projects,
      candidates: cands,
      totalFiles: cands.length,
      hint: cands.length ? null : `E-${opts.eid} 没有 file 字段（不是代码符号？用 element_get 看字段）`,
    };
  }

  const tokens = tokenize(query);
  if (!tokens.length) {
    return { query, scope: roots.scope, projects: roots.projects, candidates: [], totalFiles: 0, hint: '给一个更具体的词（标识符、模块名、文件名都行）' };
  }

  const projectId = opts.project
    ? (db.prepare('SELECT id FROM projects WHERE name = ?').get(opts.project) as { id: number } | undefined)?.id ?? null
    : null;
  if (opts.project && projectId == null) {
    return {
      query,
      scope: roots.scope,
      projects: roots.projects,
      candidates: [],
      totalFiles: 0,
      hint: `没有叫 ${opts.project} 的项目；已有：${roots.projects.map((p) => p.name).join(', ') || '（空）'}`,
    };
  }
  if (opts.project && (roots.projects.find((p) => p.name === opts.project)?.elements ?? 0) === 0) {
    return {
      query,
      scope: roots.scope,
      projects: roots.projects,
      candidates: [],
      totalFiles: 0,
      hint: `${opts.project} 还没抽取（0 元素）：先跑 codemap extract --scope ${roots.scope ?? '<scope>'} --project ${opts.project}`,
    };
  }

  // 累加器：文件 → 候选
  const byFile = new Map<string, WhereCandidate & { symbolMap: Map<number, WhereSymbol> }>();
  const bump = (
    projectIdOf: number | null,
    file: string,
    score: number,
    why: string,
    sym?: { eid: number; name: string; line: number | null; exported: boolean; score: number },
    module?: { eid: number; name: string; summary: string | null } | null,
    cap = 3,
  ): void => {
    if (!file) return;
    const key = `${projectIdOf ?? 0}|${file}`;
    let c = byFile.get(key);
    if (!c) {
      const proj = projectIdOf != null ? roots.byProject.get(projectIdOf) : null;
      c = {
        project: proj?.name ?? null,
        file,
        absPath: proj ? path.join(proj.abs, file) : null,
        module: module ?? null,
        score: 0,
        symbols: [],
        why: [],
        symbolMap: new Map(),
      };
      byFile.set(key, c);
    }
    c.score += score;
    if (sym && !c.symbolMap.has(sym.eid) && c.symbolMap.size < cap) {
      c.symbolMap.set(sym.eid, { eid: sym.eid, name: sym.name, line: sym.line, exported: sym.exported, score: sym.score });
    }
    if (why && !c.why.includes(why) && c.why.length < 3) c.why.push(why);
  };

  const moduleCache = new Map<number, { eid: number; name: string; summary: string | null } | null>();

  for (const t of tokens) {
    const like = `%${t.replace(/[%_]/g, (m) => '\\' + m)}%`;
    // 1) 符号：名字 / 文件命中
    for (const s of symbolsFor(db, projectId, like)) {
      if (!s.file) continue;
      const nameHit = s.name.toLowerCase().includes(t);
      const exact = s.name.toLowerCase() === t;
      const fileHit = s.file.toLowerCase().includes(t);
      if (!nameHit && !fileHit) continue;
      const deg = inDegree(db, s.eid);
      const score = (exact ? 6 : nameHit ? 4 : 0) + (fileHit ? 3 : 0) + Math.min(2, deg);
      if (!moduleCache.has(s.eid)) moduleCache.set(s.eid, moduleOf(db, s.eid));
      bump(s.project_id, s.file, score, exact ? `符号名精确 ${s.name}` : nameHit ? `符号名含 ${t}` : `文件名含 ${t}`, {
        eid: s.eid,
        name: s.name,
        line: s.line,
        exported: !!s.exported,
        score,
      }, moduleCache.get(s.eid) ?? null);
    }
    // 2) 模块命中：名字命中 → 它包住的符号；只有 files 命中 → 只认命中的那个文件（不把兄弟文件带进来）
    for (const m of modulesFor(db, projectId, like, t)) {
      const mod = { eid: m.eid, name: m.name, summary: m.summary };
      const nameHit = m.name.toLowerCase().includes(t);
      if (nameHit) {
        const syms = db
          .prepare(
            `SELECT e.eid, e.name, e.project_id, MAX(CASE WHEN f.key='file' THEN f.value END) file,
                    MAX(CASE WHEN f.key='line' THEN f.value END) line,
                    MAX(CASE WHEN f.key='exported' THEN f.value END) exported
             FROM relations r JOIN elements e ON e.eid = r.dst
             JOIN element_fields f ON f.eid = e.eid
             WHERE r.src = ? AND e.type = 'code_symbol' AND e.deleted_at IS NULL
             GROUP BY e.eid LIMIT 3`,
          )
          .all(m.eid) as Array<{ eid: number; name: string; project_id: number | null; file: string; line: string; exported: string }>;
        for (const s of syms) {
          const file = s.file ? (JSON.parse(s.file) as string) : m.files[0];
          bump(s.project_id, file ?? '', 2, `模块 ${m.name} 命中 ${t}`, {
            eid: s.eid,
            name: s.name,
            line: s.line ? (JSON.parse(s.line) as number) : null,
            exported: s.exported ? !!(JSON.parse(s.exported) as number) : false,
            score: 2,
          }, mod);
        }
        if (m.files[0]) bump(m.project_id, m.files[0], 1, `模块 ${m.name} 的首个文件`, undefined, mod, 0);
      } else {
        for (const f of m.matchedFiles.slice(0, 3)) {
          bump(m.project_id, f, 3, `模块 ${m.name} 的文件 ${f} 命中 ${t}`, undefined, mod, 0);
        }
      }
    }
    // 3) 非代码元素（概念/文档/接口）：1 跳带出代码邻居
    const others = db
      .prepare(
        `SELECT eid, name, type, summary FROM elements
         WHERE deleted_at IS NULL AND type NOT IN ('code_symbol', 'code_module', 'constraint')
           ${projectId != null ? 'AND project_id = ?' : ''}
           AND (name LIKE ? OR summary LIKE ? OR (SELECT value FROM element_fields WHERE eid = elements.eid AND key = 'label_zh') LIKE ?)
         LIMIT 10`,
      )
      .all(...(projectId != null ? [projectId, like, like, like] : [like, like, like])) as Array<{
      eid: number;
      name: string;
      type: string;
      summary: string | null;
    }>;
    for (const o of others) {
      const nbrs = db
        .prepare(
          `SELECT e.eid, e.name, e.project_id, MAX(CASE WHEN f.key='file' THEN f.value END) file,
                  MAX(CASE WHEN f.key='line' THEN f.value END) line
           FROM relations r JOIN elements e ON e.eid = CASE WHEN r.src = ? THEN r.dst ELSE r.src END
           JOIN element_fields f ON f.eid = e.eid
           WHERE (r.src = ? OR r.dst = ?) AND e.type = 'code_symbol' AND e.deleted_at IS NULL
           GROUP BY e.eid LIMIT 3`,
        )
        .all(o.eid, o.eid, o.eid) as Array<{ eid: number; name: string; project_id: number | null; file: string; line: string }>;
      for (const s of nbrs) {
        bump(
          s.project_id,
          s.file ? (JSON.parse(s.file) as string) : '',
          1,
          `${o.type} ${clip(o.name, 20)}（E-${o.eid}）的邻居`,
          { eid: s.eid, name: s.name, line: s.line ? (JSON.parse(s.line) as number) : null, exported: false, score: 1 },
          null,
        );
      }
    }
  }

  let candidates: WhereCandidate[] = [...byFile.values()]
    .map((c) => ({
      project: c.project,
      file: c.file,
      absPath: c.absPath,
      module: c.module,
      score: c.score,
      symbols: [...c.symbolMap.values()].sort((a, b) => b.score - a.score || a.name.localeCompare(b.name)),
      why: c.why,
    }))
    .sort((a, b) => b.score - a.score || a.file.localeCompare(b.file));

  // 语义腿（E-2473）：词法不足时补候选——中文概念句/表名靠 2-gram 命中（why 标「语义」）
  if (candidates.length < limit) {
    const lexical = new Set<number>();
    for (const c of byFile.values()) for (const eidOfSym of c.symbolMap.keys()) lexical.add(eidOfSym);
    for (const h of semanticSearch(db, query, { limit: 8 })) {
      if (lexical.has(h.eid)) continue;
      const el = db
        .prepare('SELECT eid, name, type, project_id FROM elements WHERE eid = ? AND deleted_at IS NULL')
        .get(h.eid) as { eid: number; name: string; type: string; project_id: number | null } | undefined;
      if (!el) continue;
      if (projectId != null && el.project_id !== projectId) continue;
      // 约束不是代码落点：L1 由 attachBugfix 单独给，L2 不进 code_map（避免"找代码"变成"读规则清单"）
      if (el.type === 'constraint') continue;
      if (el.type === 'code_symbol') {
        const f = db
          .prepare(
            `SELECT MAX(CASE WHEN key='file' THEN value END) file, MAX(CASE WHEN key='line' THEN value END) line
             FROM element_fields WHERE eid = ?`,
          )
          .get(el.eid) as { file: string | null; line: string | null } | undefined;
        const file = f?.file ? (JSON.parse(f.file) as string) : null;
        if (!file) continue;
        bump(
          el.project_id,
          file,
          2,
          `语义命中「${clip(query, 18)}」→ ${el.name}`,
          {
            eid: el.eid,
            name: el.name,
            line: f?.line ? (JSON.parse(f.line) as number) : null,
            exported: false,
            score: 2,
          },
          moduleOf(db, el.eid),
        );
      } else if (el.type === 'code_module') {
        const files = db.prepare("SELECT value FROM element_fields WHERE eid = ? AND key = 'files'").get(el.eid) as
          | { value: string }
          | undefined;
        const first = files ? (JSON.parse(files.value) as string[])[0] : null;
        if (first) {
          bump(el.project_id, first, 1, `语义命中「${clip(query, 18)}」→ 模块 ${el.name}`, undefined, { eid: el.eid, name: el.name, summary: null }, 0);
        }
      } else {
        const nbrs = db
          .prepare(
            `SELECT e.eid, e.name, e.project_id, MAX(CASE WHEN f.key='file' THEN f.value END) file,
                    MAX(CASE WHEN f.key='line' THEN f.value END) line
             FROM relations r JOIN elements e ON e.eid = CASE WHEN r.src = ? THEN r.dst ELSE r.src END
             JOIN element_fields f ON f.eid = e.eid
             WHERE (r.src = ? OR r.dst = ?) AND e.type = 'code_symbol' AND e.deleted_at IS NULL
             GROUP BY e.eid LIMIT 2`,
          )
          .all(el.eid, el.eid, el.eid) as Array<{
          eid: number;
          name: string;
          project_id: number | null;
          file: string | null;
          line: string | null;
        }>;
        for (const s of nbrs) {
          if (!s.file) continue;
          bump(
            s.project_id,
            JSON.parse(s.file) as string,
            1,
            `语义（E-${el.eid} ${clip(el.name, 16)}）的邻居`,
            { eid: s.eid, name: s.name, line: s.line ? (JSON.parse(s.line) as number) : null, exported: false, score: 1 },
            null,
          );
        }
        // 2) 能力概念 → groups 父 → implements 模块 → 前 3 个文件（级联一层）
        //    例：E-219 change_feed（摘要含「同值写入」）→ E-2166 → src/core → elements.ts
        const parents = db.prepare("SELECT src FROM relations WHERE dst = ? AND kind = 'groups'").all(el.eid) as Array<{ src: number }>;
        for (const p of parents) {
          const mods = db.prepare("SELECT dst FROM relations WHERE src = ? AND kind = 'implements'").all(p.src) as Array<{
            dst: number;
          }>;
          for (const m of mods) {
            const modRow = db.prepare('SELECT eid, name, project_id FROM elements WHERE eid = ? AND deleted_at IS NULL').get(m.dst) as
              | { eid: number; name: string; project_id: number | null }
              | undefined;
            if (!modRow) continue;
            const fs = db.prepare("SELECT value FROM element_fields WHERE eid = ? AND key = 'files'").get(m.dst) as
              | { value: string }
              | undefined;
            if (!fs) continue;
            let files: string[] = [];
            try {
              files = (JSON.parse(fs.value) as string[]).slice(0, 3);
            } catch {
              continue;
            }
            for (const f of files) {
              bump(modRow.project_id, f, 0.5, `语义命中「${clip(query, 18)}」→ ${modRow.name}`, undefined, {
                eid: modRow.eid,
                name: modRow.name,
                summary: null,
              }, 0);
            }
          }
        }
      }
    }
    // 语义补丁会改 byFile，重建排序后的快照
    candidates = [...byFile.values()]
      .map((c) => ({
        project: c.project,
        file: c.file,
        absPath: c.absPath,
        module: c.module,
        score: c.score,
        symbols: [...c.symbolMap.values()].sort((a, b) => b.score - a.score || a.name.localeCompare(b.name)),
        why: c.why,
      }))
      .sort((a, b) => b.score - a.score || a.file.localeCompare(b.file));
  }

  const out = candidates.slice(0, limit);
  attachBugfix(db, out);
  attachZones(db, out);
  return {
    query,
    scope: roots.scope,
    projects: roots.projects,
    candidates: out,
    totalFiles: candidates.length,
    hint: candidates.length
      ? null
      : `没命中（词：${tokens.join(', ')}）。换标识符/模块名，或先 codemap extract；跨项目关系走 element_ego。`,
  };
}
