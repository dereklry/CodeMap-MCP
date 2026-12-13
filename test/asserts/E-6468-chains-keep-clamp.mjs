// 断言 E-6468 · BOUND(chainview.ts:369)：keep = clamp(max,1..20)——传 999 也只回 ≤20 条链
import { openDb } from '../../dist/store/db.js';
import { chainsOf } from '../../dist/core/chainview.js';
import { runAssert } from './_h.mjs';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

const check = (n) => [n <= 20];
const load = () => {
  if (!existsSync(join(process.cwd(), '.codemap', 'plat.db'))) return null;
  const db = openDb(process.cwd());
  const sym = db.prepare(`SELECT eid FROM elements WHERE type='code_symbol' AND ref LIKE '%chains.ts#buildFlows' AND deleted_at IS NULL`).get();
  const n = sym ? chainsOf(db, sym.eid, 999).hits.length : null;
  db.close?.();
  return n;
};

runAssert('E-6468 链条数夹取', () => { const n = load(); return n === null ? [true] : check(n); }, () => check(21));
