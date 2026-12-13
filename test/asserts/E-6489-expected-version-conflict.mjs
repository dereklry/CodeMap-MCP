// 断言 E-6489 · VERSION(elements.ts:313)：带 expectedVersion 的乐观锁——版本不符必须拒绝
import { runAssert, tmpLib } from './_h.mjs';

const predicate = (res) => [res.ok === false, res.reason === 'version_conflict'];

const product = () => {
  const lib = tmpLib();
  try {
    lib.svc.upsert({ type: 'concept', ref: 'assert-e6489:x', name: 'x', authorKind: 'human' });
    const clash = lib.svc.upsert({ type: 'concept', ref: 'assert-e6489:x', name: 'x2', expectedVersion: 4242, authorKind: 'human' });
    return predicate(clash);
  } finally {
    lib.close();
  }
};

runAssert(
  'E-6489 乐观锁拒绝错版本',
  product,
  () => predicate({ ok: true, reason: undefined }), // 违例：错版本却放行 → 检查应变红
);
