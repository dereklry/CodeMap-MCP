// 断言 E-6487 · IDEMPOTENT(elements.ts:299)：同一别名重复 upsert——element_aliases 仍只有 1 行
import { runAssert, tmpLib } from './_h.mjs';

const aliasCount = (db) => db.prepare(`SELECT COUNT(*) c FROM element_aliases WHERE alias = '断言别名A'`).get().c;
const predicate = (count) => [count === 1];

const product = () => {
  const lib = tmpLib();
  try {
    lib.svc.upsert({ type: 'concept', ref: 'assert-e6487:x', name: 'x', aliases: ['断言别名A'], authorKind: 'human' });
    lib.svc.upsert({ type: 'concept', ref: 'assert-e6487:x', name: 'x', aliases: ['断言别名A'], authorKind: 'human' });
    return predicate(aliasCount(lib.db));
  } finally {
    lib.close();
  }
};

runAssert(
  'E-6487 别名幂等',
  product,
  () => predicate(2), // 违例：重复行没被 IGNORE → 红
);
