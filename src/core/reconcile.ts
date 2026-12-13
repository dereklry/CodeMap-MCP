/**
 * design_vs_code：设计 ↔ 代码对账（P5，M6 落地清单第 5 项）。
 *
 * 红＝设计里有、但没有 `implements` 边指向任何代码（design 侧 status=missing/partial 且无实现者）；
 * 灰＝代码模块没有任何设计元素认领（没有入向 implements）。
 * 只报事实与清单，不判"该不该做"。
 */

import type { SqliteDatabase } from '../store/sqlite.js';

export interface ReconcileItem {
  eid: number;
  name: string;
  status?: string;
  layer?: string;
  project?: string;
}

export interface ReconcileData {
  red: ReconcileItem[];
  gray: ReconcileItem[];
  counts: { red: number; gray: number; design: number; modules: number };
}

function fieldOf(db: SqliteDatabase, eid: number, key: string): string {
  const r = db.prepare('SELECT value FROM element_fields WHERE eid = ? AND key = ?').get(eid, key) as { value: string } | undefined;
  if (!r) return '';
  try {
    const v = JSON.parse(r.value) as unknown;
    return typeof v === 'string' ? v : String(v);
  } catch {
    return r.value;
  }
}

export function reconcileData(db: SqliteDatabase, limit = 8): ReconcileData {
  const rows = db
    .prepare(
      `SELECT e.eid, e.name,
              MAX(CASE WHEN f.key = 'status' THEN f.value END) st,
              MAX(CASE WHEN f.key = 'layer' THEN f.value END) ly
       FROM elements e JOIN element_fields f ON f.eid = e.eid
       WHERE e.deleted_at IS NULL
       GROUP BY e.eid
       HAVING st IS NOT NULL`,
    )
    .all() as Array<{ eid: number; name: string; st: string; ly: string | null }>;

  const impl = new Set(
    (db.prepare("SELECT DISTINCT src FROM relations WHERE kind = 'implements' AND status = 'active'").all() as Array<{ src: number }>).map(
      (r) => r.src,
    ),
  );
  const red: ReconcileItem[] = [];
  for (const r of rows) {
    const status = fieldOf(db, r.eid, 'status');
    const layer = fieldOf(db, r.eid, 'layer');
    if (status !== 'missing' && status !== 'partial') continue;
    if (impl.has(r.eid)) continue;
    red.push({ eid: r.eid, name: fieldOf(db, r.eid, 'label_zh') || r.name, status, layer });
  }

  const implTargets = new Set(
    (db.prepare("SELECT DISTINCT dst FROM relations WHERE kind = 'implements' AND status = 'active'").all() as Array<{ dst: number }>).map(
      (r) => r.dst,
    ),
  );
  const modules = db
    .prepare("SELECT eid, name, project_id FROM elements WHERE type = 'code_module' AND deleted_at IS NULL ORDER BY eid")
    .all() as Array<{ eid: number; name: string; project_id: number | null }>;
  const projName = new Map(
    (db.prepare('SELECT id, name FROM projects').all() as Array<{ id: number; name: string }>).map((p) => [p.id, p.name]),
  );
  const gray: ReconcileItem[] = modules
    .filter((m) => !implTargets.has(m.eid))
    .map((m) => ({ eid: m.eid, name: m.name, project: m.project_id != null ? projName.get(m.project_id) ?? '' : '' }));

  return {
    red: red.slice(0, limit),
    gray: gray.slice(0, limit),
    counts: { red: red.length, gray: gray.length, design: rows.length, modules: modules.length },
  };
}
