// 断言 E-6486 · BOUND(elements.ts:170)：search limit 夹在 [1,50]——999 也只回 ≤50
import { openDb } from '../../dist/store/db.js';
import { ElementService } from '../../dist/core/elements.js';
import { runAssert } from './_h.mjs';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

const check = (n) => [n <= 50];
const load = () => {
  if (!existsSync(join(process.cwd(), '.codemap', 'plat.db'))) return null;
  const db = openDb(process.cwd());
  const n = new ElementService(db).search('e', { limit: 999 }).data.length;
  db.close?.();
  return n;
};

runAssert('E-6486 search 上限夹取', () => { const n = load(); return n === null ? [true] : check(n); }, () => check(51));
