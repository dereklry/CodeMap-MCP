// 断言 E-9175 · M07(declared.ts:115)：references 边去重（幂等）——同符号重复声明不得建第二条边。
// 判据：同一句声明 declare 两次 → 同一个 eid、且 references 边只有 1 条。
import { tmpLib } from './_h.mjs';
import { runAssert } from './_h.mjs';
import { declareConstraint } from '../../dist/core/declared.js';

const sym = (svc) => {
  const r = svc.upsert({ authorKind: 'agent', type: 'code_symbol', name: 'dup', ref: 'fixture:symbol:dup', fields: { file: { value: 'fixture.ts' }, line: { value: 1 } } });
  return r.ok ? r.data.eid : null;
};

const probe = () => {
  const lib = tmpLib();
  try {
    const eid = sym(lib.svc);
    const a = declareConstraint(lib.svc, lib.db, { eid, kind: 'GUARD', statement: '同一句声明重复写两次' });
    const b = declareConstraint(lib.svc, lib.db, { eid, kind: 'GUARD', statement: '同一句声明重复写两次' });
    const edges = lib.db.prepare(`SELECT COUNT(*) c FROM relations WHERE src = ? AND dst = ? AND kind = 'references'`).get(a.eid, eid).c;
    return { sameEid: a.eid === b.eid, edges };
  } finally {
    lib.close();
  }
};

runAssert(
  'E-9175 references 边幂等',
  () => {
    const r = probe();
    return [r.sameEid === true, r.edges === 1];
  },
  () => {
    // 违例样本：不去重（每次 declare 都 INSERT 一条边）
    const r = { sameEid: true, edges: 2 };
    return [r.sameEid === true, r.edges === 1];
  },
);
