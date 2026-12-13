// 断言 E-9173 · M05(chains.ts:195)：截断集合必须稳定——先按 (sinkKind,target) 字典序排再取前 N，
// 成员数只影响展示顺序，不许挤掉链。判据：**打乱输入顺序，maxFlows 截断出来的那 N 条必须一模一样**。
import { buildFlows } from '../../dist/code/chains.js';
import { runAssert } from './_h.mjs';

const nodes = new Map([
  ['a#entry', { key: 'a#entry', name: 'entry', file: 'a.ts', line: 1 }],
  ['a#mid', { key: 'a#mid', name: 'mid', file: 'a.ts', line: 5 }],
]);
const edges = [
  { from: 'a#entry', to: 'a#mid', kind: 'calls' },
];
// 一个入口打到 5 个不同终点；maxFlows=3 时必须稳定留 3 条（按 sinkKind,target 排）
const sinks = new Map([
  ['a#mid', [
    { kind: 'db', key: 'db:upsert', line: 9 },
    { kind: 'dom', key: 'dom:classList', line: 10 },
    { kind: 'http', key: 'http:POST /api', line: 11 },
    { kind: 'state', key: 'state:POS', line: 12 },
    { kind: 'storage', key: 'storage:localStorage', line: 13 },
  ]],
]);

const keysOf = (flows) => flows.map((f) => `${f.sinkKind}:${f.target}`).sort().join(' | ');
const run = (order) => {
  const sinkList = sinks.get('a#mid');
  const perm = order.map((i) => sinkList[i]);
  return buildFlows(nodes, edges, new Map([['a#mid', perm]]), { maxFlows: 3, maxDepth: 4 });
};

runAssert(
  'E-9173 截断集合稳定',
  () => {
    const a = keysOf(run([0, 1, 2, 3, 4]));
    const b = keysOf(run([4, 0, 3, 1, 2]));
    return [a === b, a.split(' | ').length === 3];
  },
  () => {
    // 违例样本：先 slice 再 sort（留的是输入顺序前 3 条）——两种顺序会得到不同集合
    const bad = (order) => order.map((i) => `k${i}`).slice(0, 3).sort().join(' | ');
    return [bad([0, 1, 2, 3, 4]) === bad([4, 0, 3, 1, 2])];
  },
);
