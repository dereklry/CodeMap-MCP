/**
 * 共享值整体（读侧）：把 `code_symbol.model_zones` 读成紧凑的 ZoneView。
 *
 * 目的（用户 2026-10-24 定的目标）：AI 改 A 之前，能看到"A+B+e 是一个整体"。
 * 这里**只做提示，不做拦截**：不判断改得对不对，也不要求必须改谁。
 *
 * 注意：不引 models.ts 的类型，避免 core → code 的反向依赖；字段形状按 JSON 读。
 */

import type { SqliteDatabase } from '../store/sqlite.js';

export interface ZoneSiteView {
  file: string;
  line: number;
  symbol: string;
  role: string;
  note?: string;
}

export interface ZoneView {
  model: string;
  label: string;
  value: string[];
  invariant: string;
  statement: string;
  writer: string;
  sites: ZoneSiteView[];
}

/** code_map 用：再加一个可点开的入口 E-号 + 参与者名字（给一行提示） */
export interface ZoneHint extends ZoneView {
  anchorEid: number;
  participantNames: string[];
}

export function zoneKey(z: Pick<ZoneView, 'model' | 'value' | 'writer'>): string {
  return `${z.model}|${z.value.join('|')}|${z.writer}`;
}

function parseZone(raw: unknown): ZoneView | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  if (typeof o.model !== 'string' || !Array.isArray(o.value) || !Array.isArray(o.sites)) return null;
  return {
    model: o.model,
    label: typeof o.label === 'string' ? o.label : o.model,
    value: o.value.filter((x): x is string => typeof x === 'string'),
    invariant: typeof o.invariant === 'string' ? o.invariant : '',
    statement: typeof o.statement === 'string' ? o.statement : '',
    writer: typeof o.writer === 'string' ? o.writer : '',
    sites: (o.sites as unknown[])
      .map((s) => {
        if (!s || typeof s !== 'object') return null;
        const x = s as Record<string, unknown>;
        if (typeof x.file !== 'string' || typeof x.line !== 'number' || typeof x.role !== 'string') return null;
        return {
          file: x.file,
          line: x.line,
          symbol: typeof x.symbol === 'string' ? x.symbol : '',
          role: x.role,
          ...(typeof x.note === 'string' ? { note: x.note } : {}),
        };
      })
      .filter((x): x is ZoneSiteView => !!x),
  };
}

/** 一次取多个符号的 zone（code_map 用）；每个符号最多 3 个，按 model+value+writer 去重 */
export function zonesForEids(db: SqliteDatabase, eids: number[]): Map<number, ZoneView[]> {
  const out = new Map<number, ZoneView[]>();
  const ids = [...new Set(eids)].filter((x) => Number.isFinite(x));
  if (!ids.length) return out;
  const ph = ids.map(() => '?').join(',');
  const rows = db
    .prepare(`SELECT eid, value FROM element_fields WHERE key = 'model_zones' AND eid IN (${ph})`)
    .all(...ids) as Array<{ eid: number; value: string }>;
  for (const r of rows) {
    let raw: unknown;
    try {
      raw = JSON.parse(r.value);
    } catch {
      continue;
    }
    if (!Array.isArray(raw)) continue;
    const seen = new Set<string>();
    const zones: ZoneView[] = [];
    for (const x of raw) {
      const z = parseZone(x);
      if (!z) continue;
      const key = zoneKey(z);
      if (seen.has(key)) continue;
      seen.add(key);
      zones.push(z);
      if (zones.length >= 3) break;
    }
    if (zones.length) out.set(r.eid, zones);
  }
  return out;
}

export function zonesOfEid(db: SqliteDatabase, eid: number): ZoneView[] {
  return zonesForEids(db, [eid]).get(eid) ?? [];
}
