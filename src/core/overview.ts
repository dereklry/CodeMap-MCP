/** 鸟瞰数据：MCP 的 element_overview 与 2D UI 共用同一份聚合，避免两套口径。 */

import type { SqliteDatabase } from '../store/sqlite.js';
import { roadmapData } from './roadmap.js';

export interface OverviewData {
  project: string;
  totals: { elements: number; fields: number; byState: Record<string, number>; stale: number; hidden: number };
  byType: Array<{ type: string; count: number }>;
  recent: Array<{ eid: number; type: string; name: string; summary: string | null; state: string }>;
  unaligned: Array<{ eid: number; name: string; keys: string[] }>;
  merges: number;
  edges: { auto: number; manual: number; pending: number; dangling: number };
}

export function overviewData(db: SqliteDatabase, project: string): OverviewData {
  const one = <T>(sql: string, ...p: unknown[]): T => db.prepare(sql).get(...p) as T;
  const all = <T>(sql: string, ...p: unknown[]): T[] => db.prepare(sql).all(...p) as T[];

  const elements = one<{ c: number }>(
    'SELECT COUNT(*) c FROM elements WHERE deleted_at IS NULL AND eid NOT IN (SELECT eid FROM element_tombstones)',
  ).c;
  const fields = one<{ c: number }>('SELECT COUNT(*) c FROM element_fields').c;
  const byState = Object.fromEntries(
    all<{ state: string; c: number }>('SELECT state, COUNT(*) c FROM element_fields GROUP BY state').map((r) => [r.state, r.c]),
  );
  const hidden = one<{ c: number }>("SELECT COUNT(*) c FROM element_curation WHERE attention = 'hidden'").c;
  const byType = all<{ type: string; count: number }>(
    `SELECT type, COUNT(*) count FROM elements
     WHERE deleted_at IS NULL AND eid NOT IN (SELECT eid FROM element_tombstones)
     GROUP BY type ORDER BY count DESC`,
  );
  const recent = all<{ eid: number; type: string; name: string; summary: string | null; state: string }>(
    `SELECT eid, type, name, summary, state FROM elements
     WHERE deleted_at IS NULL AND eid NOT IN (SELECT eid FROM element_tombstones)
     ORDER BY updated_at DESC LIMIT 12`,
  );
  const unaligned = all<{ eid: number; name: string; keys: string }>(
    `SELECT f.eid, e.name, GROUP_CONCAT(f.key) keys
     FROM element_fields f JOIN elements e ON e.eid = f.eid
     WHERE f.state = 'stale'
     GROUP BY f.eid ORDER BY f.eid LIMIT 8`,
  ).map((r) => ({ eid: r.eid, name: r.name, keys: r.keys.split(',') }));
  const merges = one<{ c: number }>('SELECT COUNT(*) c FROM element_merges').c;
  const edges = {
    auto: one<{ c: number }>("SELECT COUNT(*) c FROM relations WHERE provenance = 'auto'").c,
    manual: one<{ c: number }>("SELECT COUNT(*) c FROM relations WHERE provenance = 'manual'").c,
    pending: one<{ c: number }>("SELECT COUNT(*) c FROM relations WHERE status = 'pending'").c,
    dangling: one<{ c: number }>("SELECT COUNT(*) c FROM relations WHERE status = 'dangling'").c,
  };
  return {
    project,
    totals: { elements, fields, byState, stale: byState.stale ?? 0, hidden },
    byType,
    recent,
    unaligned,
    merges,
    edges,
  };
}

export interface GraphModule {
  eid: number;
  name: string;
  /** 父/合并项目聚合子项目时，标出这个模块属于哪个子项目 */
  projectId?: number | null;
  projectName?: string | null;
  labelZh: string | null;
  role: string | null;
  layer: string | null;
  summary: string | null;
  files: number;
  exports: Array<{ name: string; kind: string; line: number }>;
  deps: string[];
  /** 入接口：有多少个模块 import 我；出接口：我 import 了多少个模块 */
  incoming: number;
  outgoing: number;
  /** 裁剪态（R15）：watch|normal|muted|hidden，null=normal */
  attention: string | null;
}

export interface GraphData {
  project: { eid: number; name: string; labelZh?: string | null; role?: string | null } | null;
  modules: GraphModule[];
  external: Array<{ eid: number; type: string; labelZh: string; name: string; role: string | null; attention: string | null }>;
  requirements: Array<{ eid: number; labelZh: string; status: string; designRef: string; stage: string; evidence: string; name: string; attention: string | null }>;
  /** AI 支撑能力（layer=AI支撑）：与设计需求同构，单独一条带（P5 收口后可视化） */
  capabilities: Array<{ eid: number; labelZh: string; status: string; stage: string; evidence: string; name: string; attention: string | null; isGroup: boolean }>;
  /** 流程节点（layer=流程）：LLM 参与的归档/雷达回路，人工补线后可视化 */
  flowNodes: Array<{ eid: number; name: string; labelZh: string; status: string; role: string; attention: string | null }>;
  symbols: Array<{ eid: number; name: string; kind: string; line: number; moduleEid: number | null }>;
  /** 子项目（项目树下一层）：合并项目在 2D 里也能看到并点开 */
  children: Array<{ eid: number | null; name: string; root: string; elements: number; modules: number }>;
  /** 当前项目的上级（用于从子项目回到集合）/ 根项目为 null */
  parent: { eid: number | null; name: string; kind: string | null } | null;
  imports: Array<{ src: number; dst: number; id: number }>;
  manualEdges: Array<{ src: number; dst: number; kind: string; note: string | null; label: string | null; id: number }>;
  groupEdges: Array<{ src: number; dst: number; id: number }>;
  counts: { modules: number; symbols: number; imports: number; external: number; requirements: number; capabilities: number };
}

/** 没有 layer 字段的模块（抽取器不产 layer）按路径推断，只用于分排展示 */
function inferLayer(name: string): string {
  if (name === 'scripts' || name === 'tools') return '工具';
  if (name === 'test' || name.startsWith('test/')) return '测试';
  if (name.includes('store') || name.includes('db')) return '存储';
  if (name.includes('mcp') || name.includes('http') || name.includes('api')) return '接口';
  if (name === '.' || name === 'src' || name.includes('cli') || name.includes('web')) return '入口';
  return '核心';
}

/** 2D 首屏数据：一个项目 → 模块卡片 + 符号 + 模块间 imports */
export function graphData(db: SqliteDatabase, project?: string): GraphData {
  const proj =
    (project
      ? (db.prepare("SELECT eid, name FROM elements WHERE ref = ? OR name = ?").get(`project:${project}`, project) as
          | { eid: number; name: string }
          | undefined)
      : undefined) ??
    (db.prepare("SELECT eid, name FROM elements WHERE type = 'project' ORDER BY eid LIMIT 1").get() as
      | { eid: number; name: string }
      | undefined) ??
    null;

  const projectRowId = proj
    ? ((db.prepare('SELECT id FROM projects WHERE name = ? ORDER BY id LIMIT 1').get(proj.name) as { id: number } | undefined)?.id ?? null)
    : null;

  // 父项目/合并项目的 2D 图＝它自己 + 所有后代项目的元素（子项目卡片仍保留做导航）。
  // 不聚合的话，父卡片点开只有自己的模块，用户会以为子项目元素丢了。
  const rows = db
    .prepare(
      `WITH RECURSIVE tree(id) AS (
         SELECT id FROM projects WHERE id = ?
         UNION ALL SELECT p.id FROM projects p JOIN tree t ON p.parent_id = t.id
       )
       SELECT eid, name, summary, type, project_id FROM elements
       WHERE deleted_at IS NULL AND eid NOT IN (SELECT eid FROM element_tombstones)
         AND type IN ('code_module','code_symbol','view')
         AND (? IS NULL OR project_id IN (SELECT id FROM tree))
       ORDER BY type, name`,
    )
    .all(projectRowId, projectRowId) as Array<{
    eid: number;
    name: string;
    summary: string | null;
    type: string;
    project_id: number | null;
  }>;
  const projectNames = new Map(
    (db.prepare('SELECT id, name FROM projects').all() as Array<{ id: number; name: string }>).map((p) => [p.id, p.name]),
  );

  const eids = new Set(rows.map((r) => r.eid));  const edges = (
    db
      .prepare(
        `SELECT id, src, dst, kind FROM relations
         WHERE kind IN ('contains','imports') ORDER BY id`,
      )
      .all() as Array<{ id: number; src: number; dst: number; kind: string }>
  ).filter((e) => eids.has(e.src) || eids.has(e.dst));

  const contains = edges.filter((e) => e.kind === 'contains');
  const imports = edges.filter((e) => e.kind === 'imports').filter((e) => eids.has(e.src) && eids.has(e.dst));

  const inDeg = new Map<number, Set<number>>();
  const outDeg = new Map<number, Set<number>>();
  for (const e of imports) {
    if (!outDeg.has(e.src)) outDeg.set(e.src, new Set());
    outDeg.get(e.src)!.add(e.dst);
    if (!inDeg.has(e.dst)) inDeg.set(e.dst, new Set());
    inDeg.get(e.dst)!.add(e.src);
  }

  const modules = rows.filter((r) => r.type === 'code_module' || r.type === 'view');
  const symbols = rows.filter((r) => r.type === 'code_symbol');
  const moduleOf = new Map<number, number>();
  for (const c of contains) {
    // contains 里 src 可能是 module 或 project；只记 module→symbol
    if (modules.some((m) => m.eid === c.src) && symbols.some((s) => s.eid === c.dst)) moduleOf.set(c.dst, c.src);
  }

  const fieldOf = (eid: number, key: string): unknown => {
    const r = db.prepare('SELECT value FROM element_fields WHERE eid = ? AND key = ?').get(eid, key) as
      | { value: string }
      | undefined;
    if (!r) return null;
    try {
      return JSON.parse(r.value) as unknown;
    } catch {
      return r.value;
    }
  };
  const attentionOf = (eid: number): string | null =>
    ((db.prepare(`SELECT attention FROM element_curation WHERE eid = ? AND key = '*'`).get(eid) as
      | { attention: string }
      | undefined)?.attention ?? null);

  const extRows = db
    .prepare(
      `SELECT e.eid, e.type, e.name FROM elements e
       JOIN element_fields f ON f.eid = e.eid AND f.key = 'layer'
       WHERE e.deleted_at IS NULL AND e.eid NOT IN (SELECT eid FROM element_tombstones)
         AND json_extract(f.value, '$') = '外部'
       ORDER BY e.eid`,
    )
    .all() as Array<{ eid: number; type: string; name: string }>;
  const external = extRows.map((e) => ({
    eid: e.eid,
    type: e.type,
    labelZh: (fieldOf(e.eid, 'label_zh') as string | null) ?? e.name,
    name: e.name,
    role: (fieldOf(e.eid, 'role') as string | null) ?? null,
    attention: attentionOf(e.eid),
  }));
  const allIds = new Set<number>([...eids, ...extRows.map((e) => e.eid)]);
  const reqRows = db
    .prepare(
      `WITH RECURSIVE tree(id) AS (
         SELECT id FROM projects WHERE id = ?
         UNION ALL SELECT p.id FROM projects p JOIN tree t ON p.parent_id = t.id
       )
       SELECT e.eid, e.name FROM elements e
       JOIN element_fields f ON f.eid = e.eid AND f.key = 'layer'
       WHERE e.deleted_at IS NULL AND e.eid NOT IN (SELECT eid FROM element_tombstones)
         AND json_extract(f.value, '$') = '设计'
         AND (? IS NULL OR e.project_id IN (SELECT id FROM tree))
       ORDER BY e.eid`,
    )
    .all(projectRowId, projectRowId) as Array<{ eid: number; name: string }>;
  const requirements = reqRows.map((e) => ({
    eid: e.eid,
    name: e.name,
    labelZh: (fieldOf(e.eid, 'label_zh') as string | null) ?? e.name,
    status: String(fieldOf(e.eid, 'status') ?? ''),
    designRef: String(fieldOf(e.eid, 'design_ref') ?? ''),
    stage: String(fieldOf(e.eid, 'stage') ?? ''),
    evidence: String(fieldOf(e.eid, 'impl_evidence') ?? ''),
    attention: attentionOf(e.eid),
  }));
  for (const r of reqRows) allIds.add(r.eid);

  // AI 支撑能力（layer=AI支撑）：和设计需求同构，只是另一条带
  const capRows = db
    .prepare(
      `WITH RECURSIVE tree(id) AS (
         SELECT id FROM projects WHERE id = ?
         UNION ALL SELECT p.id FROM projects p JOIN tree t ON p.parent_id = t.id
       )
       SELECT e.eid, e.name,
              EXISTS (SELECT 1 FROM relations r WHERE r.src = e.eid AND r.kind = 'groups' AND r.status = 'active') is_group
       FROM elements e
       JOIN element_fields f ON f.eid = e.eid AND f.key = 'layer'
       WHERE e.deleted_at IS NULL AND e.eid NOT IN (SELECT eid FROM element_tombstones)
         AND json_extract(f.value, '$') = 'AI支撑'
         AND (? IS NULL OR e.project_id IN (SELECT id FROM tree))
       ORDER BY e.eid`,
    )
    .all(projectRowId, projectRowId) as Array<{ eid: number; name: string; is_group: number }>;
  const capabilities = capRows.map((e) => ({
    eid: e.eid,
    name: e.name,
    labelZh: (fieldOf(e.eid, 'label_zh') as string | null) ?? e.name,
    status: String(fieldOf(e.eid, 'status') ?? ''),
    stage: String(fieldOf(e.eid, 'stage') ?? ''),
    evidence: String(fieldOf(e.eid, 'impl_evidence') ?? ''),
    attention: attentionOf(e.eid),
    isGroup: e.is_group === 1,
  }));
  for (const r of capRows) allIds.add(r.eid);
  // 流程节点（layer=流程）：归档/雷达回路的 LLM 参与环节，人工补线后在图里连成环
  const flowRows = db
    .prepare(
      `WITH RECURSIVE tree(id) AS (
         SELECT id FROM projects WHERE id = ?
         UNION ALL SELECT p.id FROM projects p JOIN tree t ON p.parent_id = t.id
       )
       SELECT e.eid, e.name FROM elements e
       JOIN element_fields f ON f.eid = e.eid AND f.key = 'layer'
       WHERE e.deleted_at IS NULL AND e.eid NOT IN (SELECT eid FROM element_tombstones)
         AND json_extract(f.value, '$') = '流程'
         AND (? IS NULL OR e.project_id IN (SELECT id FROM tree))
       ORDER BY e.eid`,
    )
    .all(projectRowId, projectRowId) as Array<{ eid: number; name: string }>;
  const flowNodes = flowRows.map((e) => ({
    eid: e.eid,
    name: e.name,
    labelZh: (fieldOf(e.eid, 'label_zh') as string | null) ?? e.name,
    status: String(fieldOf(e.eid, 'status') ?? ''),
    role: String(fieldOf(e.eid, 'role') ?? ''),
    attention: attentionOf(e.eid),
  }));
  for (const r of flowRows) allIds.add(r.eid);
  const manualEdges = (
    db.prepare(`SELECT id, src, dst, kind, label, note FROM relations WHERE provenance = 'manual' AND status = 'active' ORDER BY id`).all() as Array<{
      id: number;
      src: number;
      dst: number;
      kind: string;
      label: string | null;
      note: string | null;
    }>
  ).filter((r) => allIds.has(r.src) && allIds.has(r.dst) && r.kind !== 'groups');
  // 端口计数把手工/语义关系也算上（人→页面、AI→MCP 也是接口）
  for (const e of manualEdges) {
    if (!outDeg.has(e.src)) outDeg.set(e.src, new Set());
    outDeg.get(e.src)!.add(e.dst);
    if (!inDeg.has(e.dst)) inDeg.set(e.dst, new Set());
    inDeg.get(e.dst)!.add(e.src);
  }
  // 包住式合并的 groups 边（父→子），单独画、不计入端口
  const groupEdges = (
    db.prepare(`SELECT id, src, dst FROM relations WHERE kind = 'groups' AND status = 'active' ORDER BY id`).all() as Array<{ id: number; src: number; dst: number }>
  ).filter((r) => allIds.has(r.src) && allIds.has(r.dst));

  const childRows = projectRowId
    ? (db
        .prepare(
          `SELECT p.name, p.root,
                  (SELECT COUNT(*) FROM elements e WHERE e.project_id = p.id AND e.deleted_at IS NULL) elems,
                  (SELECT COUNT(*) FROM elements e WHERE e.project_id = p.id AND e.deleted_at IS NULL AND e.type = 'code_module') mods
           FROM projects p WHERE p.parent_id = ? ORDER BY p.name`,
        )
        .all(projectRowId) as Array<{ name: string; root: string; elems: number; mods: number }>)
    : [];
  const children = childRows.map((c) => ({
    eid:
      ((db.prepare('SELECT eid FROM elements WHERE ref = ?').get(`project:${c.name}`) as { eid: number } | undefined)?.eid ?? null),
    name: c.name,
    root: c.root,
    elements: c.elems,
    modules: c.mods,
  }));
  const parentRow = projectRowId
    ? (db
        .prepare(`SELECT p.name, p.kind FROM projects p WHERE p.id = (SELECT parent_id FROM projects WHERE id = ?)`)
        .get(projectRowId) as { name: string; kind: string | null } | undefined)
    : undefined;
  const parent = parentRow
    ? {
        eid:
          ((db.prepare('SELECT eid FROM elements WHERE ref = ?').get(`project:${parentRow.name}`) as { eid: number } | undefined)?.eid ?? null),
        name: parentRow.name,
        kind: parentRow.kind,
      }
    : null;

  return {
    external,
    requirements,
    capabilities,
    flowNodes,
    children,
    parent,
    manualEdges,
    groupEdges,
    project: proj
      ? {
          eid: proj.eid,
          name: proj.name,
          labelZh: (fieldOf(proj.eid, 'label_zh') as string | null) ?? null,
          role: (fieldOf(proj.eid, 'role') as string | null) ?? null,
        }
      : null,
    modules: modules.map((m) => {
      const iface = fieldOf(m.eid, 'interface') as { exports?: Array<{ name: string; kind: string; line: number }> } | null;
      const deps = fieldOf(m.eid, 'deps') as { imports?: string[] } | null;
      const files = fieldOf(m.eid, 'files') as string[] | null;
      return {
        eid: m.eid,
        name: m.name,
        projectId: m.project_id ?? null,
        projectName: m.project_id ? (projectNames.get(m.project_id) ?? null) : null,
        labelZh: (fieldOf(m.eid, 'label_zh') as string | null) ?? null,
        role: (fieldOf(m.eid, 'role') as string | null) ?? null,
        layer: (fieldOf(m.eid, 'layer') as string | null) ?? inferLayer(m.name),
        summary: m.summary,
        files: Array.isArray(files) ? files.length : 0,
        exports: iface?.exports ?? [],
        deps: deps?.imports ?? [],
        incoming: inDeg.get(m.eid)?.size ?? 0,
        outgoing: outDeg.get(m.eid)?.size ?? 0,
        attention: attentionOf(m.eid),
      };
    }),
    symbols: symbols.map((s) => ({
      eid: s.eid,
      name: s.name,
      kind: String(fieldOf(s.eid, 'kind') ?? ''),
      line: Number(fieldOf(s.eid, 'line') ?? 0),
      moduleEid: moduleOf.get(s.eid) ?? null,
    })),
    imports,
    counts: { modules: modules.length, symbols: symbols.length, imports: imports.length, external: external.length, requirements: requirements.length, capabilities: capabilities.length },
  };
}

// ---------- project_state：给 AI 的紧凑状态摘要（设计档 §20.3） ----------

export interface StateChange {
  seq: number;
  eid: number;
  name: string;
  key: string;
  from: string;
  to: string;
  who: string;
  at: string;
}

export interface StateData {
  project: { eid: number; name: string; labelZh: string | null } | null;
  scope: string | null;
  totals: { elements: number; fields: number; edges: { auto: number; manual: number } };
  status: Record<string, number>;
  red: Array<{ eid: number; name: string; note: string }>;
  yellow: Array<{ eid: number; name: string; note: string }>;
  layers: Record<string, number>;
  /** 按层（设计/AI支撑/…）拆的 done/partial/missing（P3） */
  layerStatus: Array<{ layer: string; done: number; partial: number; missing: number }>;
  /** 最近几批（P3）：一次抽取/一次编辑一行 */
  batches: Array<{ id: string; source: string; at: string; summary: Record<string, unknown> }>;
  /** 约束分级：L1 事故 / L2 自动 / L2 推断 / 声明 */
  constraints: { l1: number; auto: number; infer: number; declared: number };
  /** 最近事故（L1）：AI 一眼看到这仓最近坏过什么 */
  recentAccidents: Array<{ eid: number; name: string; kind: string; statement: string; symptom: string; commit: string }>;
  /** 建议下一步（P3，来自 roadmap） */
  next: Array<{ eid: number; name: string; layer: string; status: string }>;
  changed: StateChange[];
  since: number;
  cursor: number;
  generatedAt: string;
}

/**
 * 一次算清"项目现在什么状态/还差什么"：计数、实现状态分布、红（未实现）/黄（部分）名单、
 * 最近字段变更（带 since 游标增量）。数字全部来自字段/历史表，不现算。
 */
export function stateData(db: SqliteDatabase, project?: string, since = 0): StateData {
  const alive = `e.deleted_at IS NULL AND e.eid NOT IN (SELECT eid FROM element_tombstones)`;
  const proj =
    (project
      ? (db.prepare("SELECT eid, name FROM elements WHERE ref = ? OR name = ?").get(`project:${project}`, project) as
          | { eid: number; name: string }
          | undefined)
      : undefined) ??
    (db.prepare("SELECT eid, name FROM elements WHERE type = 'project' ORDER BY eid LIMIT 1").get() as
      | { eid: number; name: string }
      | undefined) ??
    null;
  const fieldOf = (eid: number, key: string): unknown => {
    const r = db.prepare('SELECT value FROM element_fields WHERE eid = ? AND key = ?').get(eid, key) as { value: string } | undefined;
    if (!r) return null;
    try {
      return JSON.parse(r.value) as unknown;
    } catch {
      return r.value;
    }
  };

  const one = <T,>(sql: string, ...p: unknown[]): T => db.prepare(sql).get(...p) as T;
  const all = <T,>(sql: string, ...p: unknown[]): T[] => db.prepare(sql).all(...p) as T[];

  const scope = proj
    ? ((db
        .prepare(
          `SELECT s.name FROM projects pr JOIN scopes s ON s.id = pr.scope_id
           WHERE pr.name = ? ORDER BY pr.id LIMIT 1`,
        )
        .get(proj.name) as { name: string } | undefined)?.name ?? null)
    : null;

  const elements = one<{ c: number }>(`SELECT COUNT(*) c FROM elements e WHERE ${alive}`).c;
  const fields = one<{ c: number }>(
    `SELECT COUNT(*) c FROM element_fields f JOIN elements e ON e.eid = f.eid WHERE ${alive}`,
  ).c;
  const edges = {
    auto: one<{ c: number }>(`SELECT COUNT(*) c FROM relations WHERE provenance = 'auto'`).c,
    manual: one<{ c: number }>(`SELECT COUNT(*) c FROM relations WHERE provenance = 'manual'`).c,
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
  const recentAccidents = all<{
    eid: number;
    name: string;
    kind: string | null;
    statement: string | null;
    symptom: string | null;
    commit_hash: string | null;
  }>(
    `SELECT e.eid, e.name,
            (SELECT json_extract(value,'$') FROM element_fields WHERE eid=e.eid AND key='kind') kind,
            (SELECT json_extract(value,'$') FROM element_fields WHERE eid=e.eid AND key='statement') statement,
            (SELECT json_extract(value,'$') FROM element_fields WHERE eid=e.eid AND key='symptom') symptom,
            (SELECT json_extract(value,'$') FROM element_fields WHERE eid=e.eid AND key='commit') commit_hash
     FROM elements e
     WHERE e.type='constraint' AND e.deleted_at IS NULL AND e.state != 'missing'
       AND (SELECT json_extract(value,'$') FROM element_fields WHERE eid=e.eid AND key='tier')='bugfix'
     ORDER BY e.updated_at DESC LIMIT 4`,
  ).map((r) => ({
    eid: r.eid,
    name: r.name,
    kind: r.kind ?? '',
    statement: r.statement ?? '',
    symptom: r.symptom ?? '',
    commit: r.commit_hash ?? '',
  }));

  const status: Record<string, number> = {};
  for (const r of all<{ st: string; c: number }>(
    `SELECT json_extract(f.value, '$') st, COUNT(*) c FROM element_fields f JOIN elements e ON e.eid = f.eid
     WHERE f.key = 'status' AND ${alive} GROUP BY st`,
  )) {
    if (r.st) status[r.st] = r.c;
  }

  const listByStatus = (st: string) =>
    all<{ eid: number; name: string }>(
      `SELECT e.eid, e.name FROM element_fields f JOIN elements e ON e.eid = f.eid
       WHERE f.key = 'status' AND json_extract(f.value, '$') = ? AND ${alive} ORDER BY e.eid LIMIT 8`,
      st,
    ).map((r) => ({
      eid: r.eid,
      name: (fieldOf(r.eid, 'label_zh') as string | null) ?? r.name,
      note: String(fieldOf(r.eid, 'impl_evidence') ?? ''),
    }));
  const red = listByStatus('missing');
  const yellow = listByStatus('partial');

  const layers: Record<string, number> = {};
  for (const r of all<{ layer: string; c: number }>(
    `SELECT json_extract(f.value, '$') layer, COUNT(*) c FROM element_fields f JOIN elements e ON e.eid = f.eid
     WHERE f.key = 'layer' AND e.type IN ('code_module','view') AND ${alive} GROUP BY layer`,
  )) {
    if (r.layer) layers[r.layer] = r.c;
  }

  const changed: StateChange[] = all<
    { seq: number; eid: number; name: string; key: string; before: string | null; after: string | null; author: string | null; at: string }
  >(
    `SELECT fh.id seq, fh.eid, e.name, fh.key, fh.before, fh.after, fh.author, fh.at
     FROM field_history fh JOIN elements e ON e.eid = fh.eid
     WHERE fh.id > ? AND (fh.before IS NULL OR fh.after IS NULL OR fh.before <> fh.after)
     ORDER BY fh.id DESC LIMIT 10`,
    since,
  ).map((r) => ({
    seq: r.seq,
    eid: r.eid,
    name: (fieldOf(r.eid, 'label_zh') as string | null) ?? r.name,
    key: r.key,
    from: String(r.before ?? '∅'),
    to: String(r.after ?? '∅'),
    who: r.author ?? '?',
    at: r.at,
  }));
  const cursor = one<{ m: number | null }>('SELECT MAX(id) m FROM field_history').m ?? 0;

  // ---- P3：按层看红黄 + 最近批次 + 建议下一步 ----
  const layerStatusRows = all<{ ly: string | null; st: string | null; c: number }>(
    `SELECT json_extract(f.value, '$') ly, json_extract(s.value, '$') st, COUNT(*) c
     FROM element_fields s
     JOIN element_fields f ON f.eid = s.eid AND f.key = 'layer'
     JOIN elements e ON e.eid = s.eid
     WHERE s.key = 'status' AND ${alive}
     GROUP BY ly, st`,
  );
  const layerMap = new Map<string, { layer: string; done: number; partial: number; missing: number }>();
  for (const r of layerStatusRows) {
    const layer = r.ly ?? '未分层';
    const b = layerMap.get(layer) ?? { layer, done: 0, partial: 0, missing: 0 };
    if (r.st === 'done') b.done += r.c;
    else if (r.st === 'partial') b.partial += r.c;
    else if (r.st === 'missing') b.missing += r.c;
    layerMap.set(layer, b);
  }
  const layerStatus = [...layerMap.values()].sort(
    (a, b) => (a.layer === '设计' ? -1 : 0) - (b.layer === '设计' ? -1 : 0) || a.layer.localeCompare(b.layer),
  );

  const batchRows = all<{ batch_id: string | null; source: string | null; at: string; payload: string | null }>(
    `SELECT batch_id, source, at, payload FROM events WHERE type = 'batch.end' ORDER BY seq DESC LIMIT 3`,
  );
  const batches = batchRows.map((r) => {
    let summary: Record<string, unknown> = {};
    try {
      summary = r.payload ? (JSON.parse(r.payload) as Record<string, unknown>) : {};
    } catch {
      summary = {};
    }
    return { id: r.batch_id ?? '?', source: r.source ?? '?', at: r.at, summary };
  });

  const rm = roadmapData(db, 3);
  const next = rm.next.map((n) => ({ eid: n.eid, name: n.name, layer: n.layer, status: n.status }));

  return {
    project: proj ? { eid: proj.eid, name: proj.name, labelZh: (fieldOf(proj.eid, 'label_zh') as string | null) ?? null } : null,
    scope,
    totals: { elements, fields, edges },
    status,
    constraints,
    recentAccidents,
    red,
    yellow,
    layers,
    layerStatus,
    batches,
    next,
    changed,
    since,
    cursor,
    generatedAt: new Date().toISOString(),
  };
}
