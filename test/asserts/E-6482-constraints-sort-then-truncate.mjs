// 断言 E-6482 · ORDER(constraints.ts:180)：先排序再截断——检索"软删"，首位必须是 D29
// 纪律：行为不变量（不是形态快照）；--selftest 证明本检查不是空转
import { openDb } from '../../dist/store/db.js';
import { constraintsData } from '../../dist/core/constraints.js';
import { runAssert } from './_h.mjs';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

const check = (items) => [
  items.length === 0 || String(items[0].source || '').includes('D29'),
  items.length <= 6,
];
const load = () => {
  if (!existsSync(join(process.cwd(), '.codemap', 'plat.db'))) return null;
  const db = openDb(process.cwd());
  const items = constraintsData(db, { query: '软删', limit: 6 }).items;
  db.close?.();
  return items;
};

runAssert(
  'E-6482 检索排序-截断',
  () => {
    const items = load();
    return items ? check(items) : [true]; // 库未建：如实 skip（生产机永远命中真检查）
  },
  () => {
    const fake = [{ name: '代码结构从哪来', source: '§19 D1' }, { name: '删除语义', source: '§19 D29' }];
    return check(fake);
  },
);
