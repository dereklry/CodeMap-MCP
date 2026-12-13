// 断言 E-6398 · BOUND(chains.ts:129)：链深不超 L.maxDepth（4）——任何命中 myDepth ≤ 4
import { openDb } from '../../dist/store/db.js';
import { chainsOf } from '../../dist/core/chainview.js';
import { runAssert } from './_h.mjs';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

const check = (hits) => [hits.every((h) => h.myDepth <= 4)];
const load = () => {
  if (!existsSync(join(process.cwd(), '.codemap', 'plat.db'))) return null;
  const db = openDb(process.cwd());
  const sym = db.prepare(`SELECT eid FROM elements WHERE type='code_symbol' AND ref LIKE '%chains.ts#buildFlows' AND deleted_at IS NULL`).get();
  const hits = sym ? chainsOf(db, sym.eid, 6).hits : [];
  db.close?.();
  return { hits, has: !!sym };
};

runAssert(
  'E-6398 链深上限',
  () => { const d = load(); return !d || !d.has ? [true] : check(d.hits); },
  () => check([{ myDepth: 9 }]),
);
