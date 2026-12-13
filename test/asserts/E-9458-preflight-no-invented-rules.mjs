// 断言 E-9458 · M04(preflight.ts:208)：先判 sinks 查询结果 r 存在，再用 r.value——
// 取不到就返回 false，不猜"有写路径"。判据：一个没有任何约束/zone 的符号，卡上 own=0、必看=0（不编造）。
import { tmpLib, runAssert } from './_h.mjs';
import { preflightData } from '../../dist/core/preflight.js';

const probe = () => {
  const lib = tmpLib();
  try {
    const r = lib.svc.upsert({ authorKind: 'agent', type: 'code_symbol', name: 'bare', ref: 'fixture:symbol:bare', fields: { file: { value: 'bare.ts' }, line: { value: 1 } } });
    const d = preflightData(lib.db, { eid: r.data.eid });
    return { own: d.ownCount, must: d.counts.must, should: d.counts.should };
  } finally {
    lib.close();
  }
};

const check = (r) => [r.own === 0, r.must === 0, r.should === 0];

runAssert(
  'E-9458 无事实不编造规则',
  () => check(probe()),
  () => {
    // 违例样本：查不到 sinks 却"猜"出写路径/必看
    return check({ own: 1, must: 2, should: 1 });
  },
);
