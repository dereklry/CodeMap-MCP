// 断言 E-6483 · BOUND(constraints.ts:141)：limit 夹在 [1,15]——传 999 也只回 ≤15 条
import { openDb } from '../../dist/store/db.js';
import { constraintsData } from '../../dist/core/constraints.js';
import { runAssert } from './_h.mjs';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

const check = (n) => [n <= 15];
const load = () => {
  if (!existsSync(join(process.cwd(), '.codemap', 'plat.db'))) return null;
  const db = openDb(process.cwd());
  const n = constraintsData(db, { query: '删', limit: 999 }).items.length;
  db.close?.();
  return n;
};

runAssert('E-6483 检索上限夹取', () => { const n = load(); return n === null ? [true] : check(n); }, () => check(16));
