/**
 * verify：改完算不算过（P4）。
 *
 * 跑测试只走 CLI（`codemap verify`），结果写成 `verify.run` 事件；MCP 侧只读——
 * 不让「工具调用」带副作用（同 P1 的分工）。跑完顺便进批次，change_feed 能看到。
 */

import type { SqliteDatabase } from '../store/sqlite.js';

export interface VerifyRun {
  seq: number;
  at: string;
  suite: string;
  ok: boolean;
  assertions: number | null;
  ms: number;
  tail: string;
  batchId: string | null;
}

export interface VerifyData {
  runs: VerifyRun[];
  /** 最近一次"整批全绿"：同一批次里 ≥2 套、全部 ok */
  lastGreenAt: string | null;
  lastGreenSuites: string[];
}

export function verifyData(db: SqliteDatabase, limit = 6): VerifyData {
  const rows = db
    .prepare("SELECT seq, at, payload, batch_id FROM events WHERE type = 'verify.run' ORDER BY seq DESC LIMIT ?")
    .all(Math.max(2, Math.min(40, limit * 2))) as Array<{ seq: number; at: string; payload: string | null; batch_id: string | null }>;

  const runs: VerifyRun[] = rows.map((r) => {
    let p: Record<string, unknown> = {};
    try {
      p = r.payload ? (JSON.parse(r.payload) as Record<string, unknown>) : {};
    } catch {
      p = {};
    }
    return {
      seq: r.seq,
      at: r.at,
      suite: String(p.suite ?? '?'),
      ok: p.ok === true,
      assertions: typeof p.assertions === 'number' ? p.assertions : null,
      ms: typeof p.ms === 'number' ? p.ms : 0,
      tail: String(p.tail ?? ''),
      batchId: r.batch_id,
    };
  });

  // 按批次聚合：同一批里 ≥2 套且全 ok ⇒ 一次"整批全绿"
  const groups = new Map<string, VerifyRun[]>();
  for (const r of runs) {
    if (!r.batchId) continue;
    const g = groups.get(r.batchId) ?? [];
    g.push(r);
    groups.set(r.batchId, g);
  }
  let best: { seq: number; at: string; suites: string[] } | null = null;
  for (const g of groups.values()) {
    if (g.length < 2 || !g.every((x) => x.ok)) continue;
    const seq = Math.max(...g.map((x) => x.seq));
    if (!best || seq > best.seq) best = { seq, at: g[0]!.at, suites: g.map((x) => x.suite).sort() };
  }

  return { runs: runs.slice(0, limit), lastGreenAt: best?.at ?? null, lastGreenSuites: best?.suites ?? [] };
}
