/**
 * 按规模分档预算（E-2471）。
 *
 * 照 codegraph 的单调不变量：**大档不得比小档给得更少**。
 *   <500 文件   → 5000
 *   500–5000    → 7000
 *   >5000       → 9000
 *
 * 规模取 sync_state 的已抽取文件数（抽取是"仓有多大"的唯一事实源），
 * 不取元素数——元素数含人工 concept，会被"图先行"灌大。
 */

import type { SqliteDatabase } from '../store/sqlite.js';

export type BudgetTier = 'small' | 'mid' | 'large';

export interface TierBudget {
  tier: BudgetTier;
  files: number;
  budget: number;
}

export function tierForFiles(files: number): TierBudget {
  const n = Number.isFinite(files) && files > 0 ? Math.floor(files) : 0;
  if (n < 500) return { tier: 'small', files: n, budget: 5000 };
  if (n <= 5000) return { tier: 'mid', files: n, budget: 7000 };
  return { tier: 'large', files: n, budget: 9000 };
}

export function defaultBudgetFor(db: SqliteDatabase): TierBudget {
  const row = db.prepare('SELECT COUNT(*) c FROM sync_state').get() as { c: number };
  return tierForFiles(row.c);
}
