// 断言 E-6397 · ORDER(chains.ts:191)：截断集合稳定——同一库同一入参两次调用，命中集必须逐字节一致
import { openDb } from '../../dist/store/db.js';
import { chainsOf } from '../../dist/core/chainview.js';
import { runAssert } from './_h.mjs';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

const same = (a, b) => [JSON.stringify(a) === JSON.stringify(b)];
const load = () => {
  if (!existsSync(join(process.cwd(), '.codemap', 'plat.db'))) return null;
  const db = openDb(process.cwd());
  const sym = db.prepare(`SELECT eid FROM elements WHERE type='code_symbol' AND ref LIKE '%chains.ts#buildFlows' AND deleted_at IS NULL`).get();
  if (!sym) { db.close?.(); return null; }
  const r1 = chainsOf(db, sym.eid, 6).hits;
  const r2 = chainsOf(db, sym.eid, 6).hits;
  db.close?.();
  return { r1, r2 };
};

runAssert(
  'E-6397 链截断集稳定',
  () => { const d = load(); return d ? same(d.r1, d.r2) : [true]; },
  () => { const a = [{ flowEid: 1 }, { flowEid: 2 }]; return same(a, a.slice().reverse()); },
);
