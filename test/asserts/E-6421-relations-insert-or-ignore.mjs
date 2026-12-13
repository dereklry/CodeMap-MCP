// 断言 E-6421 · IDEMPOTENT(extract.ts:888)：同 src+dst+kind 的边重复建——relations 仍只有 1 行（INSERT OR IGNORE）
import { runAssert, tmpLib } from './_h.mjs';

const relCount = (db) => db.prepare(`SELECT COUNT(*) c FROM relations WHERE src = 1 AND dst = 2 AND kind = 'contains'`).get().c;
const predicate = (count) => [count === 1];

const product = () => {
  const lib = tmpLib();
  try {
    lib.svc.upsert({ type: 'concept', ref: 'assert-e6421:a', name: 'a', authorKind: 'human' });
    lib.svc.upsert({ type: 'concept', ref: 'assert-e6421:b', name: 'b', authorKind: 'human' });
    const a = lib.db.prepare(`SELECT eid FROM elements WHERE ref = 'assert-e6421:a'`).get().eid;
    const b = lib.db.prepare(`SELECT eid FROM elements WHERE ref = 'assert-e6421:b'`).get().eid;
    lib.svc.link({ src: a, dst: b, kind: 'contains', provenance: 'auto', author: 'agent', authorKind: 'agent' });
    lib.svc.link({ src: a, dst: b, kind: 'contains', provenance: 'auto', author: 'agent', authorKind: 'agent' });
    const count = lib.db.prepare('SELECT COUNT(*) c FROM relations WHERE src = ? AND dst = ? AND kind = ?').get(a, b, 'contains').c;
    return predicate(count);
  } finally {
    lib.close();
  }
};

runAssert(
  'E-6421 relations 幂等写入',
  product,
  () => predicate(2), // 违例：同边插了第二遍 → 红
);
