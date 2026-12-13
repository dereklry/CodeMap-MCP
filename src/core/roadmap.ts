/**
 * roadmap：按「层」看红黄，并给下一步建议。
 *
 * 为什么不按 M0–M6：设计档的阶段是给人排期用的，R 元素上没有可靠的 stage 字段；
 * 硬编一张映射表等于把"猜"写进数据。这里用**已存在的 layer 字段**（设计 / AI支撑 / 外部…）
 * 做分组，再加上 `depends_on` 边判阻塞——都能从库里查到，不依赖人工维护阶段号。
 *
 * 建议规则（确定性）：missing 且没有指向"未完成"元素的 depends_on 边；
 * 排序＝层优先级（设计→AI支撑→其它）＋ E 号升序。
 */

import type { SqliteDatabase } from '../store/sqlite.js';

export interface RoadmapLayer {
  layer: string;
  done: number;
  partial: number;
  missing: number;
  total: number;
}

export interface RoadmapItem {
  eid: number;
  name: string;
  status: string;
  layer: string;
  blockedBy: number[];
}

export interface RoadmapData {
  layers: RoadmapLayer[];
  next: RoadmapItem[];
  blocked: RoadmapItem[];
  totals: { done: number; partial: number; missing: number };
}

const LAYER_ORDER = ['设计', 'AI支撑', '外部', '入口', '接口', '核心', '存储', '工具', '测试'];
const layerRank = (layer: string): number => {
  const i = LAYER_ORDER.indexOf(layer);
  return i < 0 ? LAYER_ORDER.length + 1 : i;
};

function jsonText(v: string | null): string {
  if (v == null) return '';
  try {
    const parsed = JSON.parse(v) as unknown;
    return typeof parsed === 'string' ? parsed : String(parsed);
  } catch {
    return v;
  }
}

export function roadmapData(db: SqliteDatabase, limit = 3): RoadmapData {
  const rows = db
    .prepare(
      `SELECT e.eid, e.name,
              MAX(CASE WHEN f.key = 'status' THEN f.value END) st,
              MAX(CASE WHEN f.key = 'layer' THEN f.value END) ly,
              MAX(CASE WHEN f.key = 'label_zh' THEN f.value END) lz
       FROM elements e JOIN element_fields f ON f.eid = e.eid
       WHERE e.deleted_at IS NULL
       GROUP BY e.eid
       HAVING st IS NOT NULL
       ORDER BY e.eid`,
    )
    .all() as Array<{ eid: number; name: string; st: string; ly: string | null; lz: string | null }>;

  const statusOf = new Map(rows.map((r) => [r.eid, jsonText(r.st)]));
  const layerBuckets = new Map<string, RoadmapLayer>();
  const items: Array<RoadmapItem & { label: string }> = [];

  for (const r of rows) {
    const status = jsonText(r.st);
    const layer = jsonText(r.ly) || '未分层';
    const label = jsonText(r.lz) || r.name;
    const b = layerBuckets.get(layer) ?? { layer, done: 0, partial: 0, missing: 0, total: 0 };
    if (status === 'done') b.done++;
    else if (status === 'partial') b.partial++;
    else if (status === 'missing') b.missing++;
    b.total++;
    layerBuckets.set(layer, b);
    if (status !== 'done') items.push({ eid: r.eid, name: label, status, layer, blockedBy: [], label });
  }

  // 阻塞：本元素 depends_on 的目标还没 done
  const depRows = db
    .prepare("SELECT src, dst FROM relations WHERE kind = 'depends_on' AND status = 'active'")
    .all() as Array<{ src: number; dst: number }>;
  const byEid = new Map(items.map((it) => [it.eid, it]));
  for (const d of depRows) {
    const it = byEid.get(d.src);
    if (!it) continue;
    const target = statusOf.get(d.dst);
    if (target && target !== 'done') it.blockedBy.push(d.dst);
  }

  const open = items.filter((it) => it.blockedBy.length === 0);
  const blocked = items.filter((it) => it.blockedBy.length > 0);
  open.sort((a, b) => layerRank(a.layer) - layerRank(b.layer) || (a.status === 'missing' ? -1 : 1) - (b.status === 'missing' ? -1 : 1) || a.eid - b.eid);
  blocked.sort((a, b) => layerRank(a.layer) - layerRank(b.layer) || a.eid - b.eid);

  const layers = [...layerBuckets.values()].sort((a, b) => layerRank(a.layer) - layerRank(b.layer) || a.layer.localeCompare(b.layer));
  const totals = rows.reduce(
    (t, r) => {
      const s = jsonText(r.st);
      if (s === 'done') t.done++;
      else if (s === 'partial') t.partial++;
      else if (s === 'missing') t.missing++;
      return t;
    },
    { done: 0, partial: 0, missing: 0 },
  );

  return {
    layers,
    next: open.slice(0, Math.max(1, Math.min(8, limit))).map(({ label, ...rest }) => rest),
    blocked: blocked.slice(0, 6).map(({ label, ...rest }) => rest),
    totals,
  };
}
