// 断言 E-6619 · IDEMPOTENT(declared.ts:99)：同符号同 kind 同措辞重复声明——references 边只能 1 条，第二次 created=false
import { runAssert, tmpLib } from './_h.mjs';
import { declareConstraint } from '../../dist/core/declared.js';

const relCount = (db, symEid) =>
  db.prepare(`SELECT COUNT(*) c FROM relations WHERE dst = ? AND kind = 'references'`).get(symEid).c;
const predicate = (created2, count) => [created2 === false, count === 1];

const product = () => {
  const lib = tmpLib();
  try {
    const sym = lib.svc.upsert({ type: 'concept', ref: 'assert-e6619:sym', name: 'target', authorKind: 'human' }).data;
    const first = declareConstraint(lib.svc, lib.db, { eid: sym.eid, kind: 'ORDER', statement: '断言夹具：必须先 A 后 B', author: 'agent' });
    const second = declareConstraint(lib.svc, lib.db, { eid: sym.eid, kind: 'ORDER', statement: '断言夹具：必须先 A 后 B', author: 'agent' });
    return predicate(second?.created, relCount(lib.db, sym.eid));
  } finally {
    lib.close();
  }
};

runAssert(
  'E-6619 声明 references 幂等',
  product,
  () => predicate(true, 2), // 违例：重复声明建了第二条边 → 红
);
