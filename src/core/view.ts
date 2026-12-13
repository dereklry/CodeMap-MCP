/**
 * 当前视角（E-2469）：2D 前端把"人此刻在看哪批"上报到这里，MCP `view_get current` 读。
 *
 * 视角＝项目 + 选中元素 + 展开的组 + 可见 E 号（+ 连线模式）。**不存相机/坐标**：
 * 2D 是卡片画布，没有视口；"屏幕上这些"以可见 E 号集合为准（坐标只是本机 localStorage 的摆放）。
 */

import type { SqliteDatabase } from '../store/sqlite.js';
import { appendEvent, nowIso } from '../store/db.js';

export interface ViewSpec {
  project?: string;
  selected?: number | null;
  expanded?: number[];
  visible?: number[];
  lineMode?: string;
}

export interface CurrentView {
  spec: ViewSpec | null;
  updatedAt: string | null;
}

const ints = (v: unknown, max: number): number[] =>
  Array.isArray(v)
    ? [...new Set(v.map((x) => Number(x)).filter((n) => Number.isFinite(n) && n > 0))].slice(0, max)
    : [];

function normalise(spec: ViewSpec): ViewSpec {
  return {
    project: typeof spec.project === 'string' ? spec.project.slice(0, 120) : undefined,
    selected: Number.isFinite(Number(spec.selected)) && spec.selected != null ? Number(spec.selected) : null,
    expanded: ints(spec.expanded, 300),
    visible: ints(spec.visible, 4000),
    lineMode: typeof spec.lineMode === 'string' ? spec.lineMode.slice(0, 20) : undefined,
  };
}

/** UI 上报当前视角；同 spec 重复上报是 no-op（不刷事件）。 */
export function saveCurrentView(db: SqliteDatabase, spec: ViewSpec): { ok: true; data: { at: string; changed: boolean } } {
  const norm = normalise(spec);
  const json = JSON.stringify(norm);
  const at = nowIso();
  const cur = db.prepare("SELECT id, spec, updated_at FROM views WHERE name = 'current'").get() as
    | { id: number; spec: string; updated_at: string }
    | undefined;
  if (cur) {
    if (cur.spec === json) return { ok: true, data: { at: cur.updated_at, changed: false } };
    db.prepare("UPDATE views SET spec = ?, updated_at = ? WHERE id = ?").run(json, at, cur.id);
  } else {
    db.prepare(
      "INSERT INTO views (name, owner, spec, is_default, created_at, updated_at) VALUES ('current', 'ui', ?, 1, ?, ?)",
    ).run(json, at, at);
  }
  appendEvent(db, 'view.current', { project: norm.project, selected: norm.selected, visible: norm.visible?.length ?? 0 });
  return { ok: true, data: { at, changed: true } };
}

export function currentView(db: SqliteDatabase): CurrentView {
  const row = db.prepare("SELECT spec, updated_at FROM views WHERE name = 'current'").get() as
    | { spec: string; updated_at: string }
    | undefined;
  if (!row) return { spec: null, updatedAt: null };
  try {
    return { spec: JSON.parse(row.spec) as ViewSpec, updatedAt: row.updated_at };
  } catch {
    return { spec: null, updatedAt: row.updated_at };
  }
}
