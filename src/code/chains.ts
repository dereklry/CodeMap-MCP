// codemap-shell v1 · models:auto · framework:161066a
/**
 * 链模型（抽取器 v3）：**终点驱动的反向可达**。纯函数、确定性、零猜测。
 *
 * 立论（2026-10-23 与用户讨论定下）：代码的逻辑链条有终点——写库、写 localStorage、写 stdout、改 DOM、
 * 改共享状态。到了终点，这条链就该结束。于是先定终点（sink），从终点反向走 calls/triggers，
 * 得到若干条链；某个节点 A 若被 L1/L3/L6 三条链抽到，改 A 时就把这三条链（连同沿途注释）列出。
 *
 * 为什么不用"调用链扩散"：实测本仓 calls 边 0 条、web2d 元素化后 92 符号只有 contains——
 * UI 的互斥靠共享变量与事件注册连起来，不是函数调用（见 §18 与 constraint:D30）。
 *
 * 收敛（防链爆炸）：按 (终点类别, 终点标识) 聚合而不是按路径枚举；限深度、限节点、限成员、限条数；
 * 单点不成链。上限都是常数，宁可截断并标 truncated，不可返回无界结果。
 */

export type SinkKind = 'db' | 'storage' | 'stdout' | 'http' | 'dom' | 'state';

export interface Sink {
  kind: SinkKind;
  /** 终点标识：表名 / localStorage 的 key 函数 / 被改写的共享变量名 / DOM 目标 */
  target: string;
  line: number;
}

/** 图的一条边（calls 或 triggers）；label＝事件选择器之类的触发说明 */
export interface CodeEdge {
  from: string;
  to: string;
  kind: 'calls' | 'triggers';
  label?: string;
}

export interface CodeNodeInfo {
  key: string;
  name: string;
  file: string;
  line: number;
}

export interface FlowMember {
  key: string;
  name: string;
  file: string;
  line: number;
  /** 离终点的跳数：0＝直接写终点 */
  depth: number;
  /**
   * 这一跳从谁走过来（终点宿主为 null）。**链必须是路径，不是可达集**：
   * 实测可达集让 `dom:c.classList` 长到 25 点、值集合 51 项，按值聚焦时 28 条链一条都排除不掉；
   * 有 parent 才能还原「我 → … → 终点」这条 3–6 点的具体路径，其余分支折成计数。
   */
  parent: string | null;
  via: 'calls' | 'triggers' | null;
}

export interface Flow {
  sinkKind: SinkKind;
  target: string;
  /** 终点落点（哪个符号的哪一行真的把数据写出去） */
  sinks: Array<{ key: string; line: number }>;
  members: FlowMember[];
  /** 触发入口（事件注册的选择器等，只作说明不作节点） */
  entries: string[];
  /**
   * 互斥组＝**按赋值点**列，不是按链列（2026-10-23 实测修正）。
   * 同一个状态终点可能有多个宿主：setMode@1087 那处是三态切换，@top@1236 那处是重置回 view 一起清零——
   * 合成一组会谎报"七个标志互斥"，所以每个宿主各留自己的组。
   */
  stateGroups: Array<{ host: string; line: number; flags: string[] }>;
  truncated: boolean;
}

export interface FlowLimits {
  maxDepth?: number;
  maxNodes?: number;
  maxMembers?: number;
  maxFlows?: number;
}

export const DEFAULT_LIMITS: Required<FlowLimits> = {
  maxDepth: 4,
  maxNodes: 400,
  maxMembers: 25,
  maxFlows: 120,
};

/**
 * 从终点反向 BFS 成链。
 * @param nodes 全部代码节点（key 用 `<file>#<name>`，与符号 ref 后缀同形）
 * @param edges calls/triggers 边
 * @param sinks 每个符号的终点列表
 */
export function buildFlows(
  nodes: Map<string, CodeNodeInfo>,
  edges: CodeEdge[],
  sinks: Map<string, Sink[]>,
  limits: FlowLimits = {},
): Flow[] {
  const L = { ...DEFAULT_LIMITS, ...limits };

  // 反向邻接：谁调用了它 / 谁触发了它
  const rev = new Map<string, CodeEdge[]>();
  for (const e of edges) {
    if (!rev.has(e.to)) rev.set(e.to, []);
    rev.get(e.to)!.push(e);
  }

  // 按 (类别, 终点) 聚合 sink 宿主；同一条链可以有多个落点（例如多处写同一张表）
  const groups = new Map<string, Array<{ key: string; line: number }>>();
  for (const [key, list] of sinks) {
    for (const s of list) {
      const gk = `${s.kind}:${s.target}`;
      if (!groups.has(gk)) groups.set(gk, []);
      groups.get(gk)!.push({ key, line: s.line });
    }
  }

  const flows: Flow[] = [];
  for (const [gk, hosts] of groups) {
    const sep = gk.indexOf(':');
    const sinkKind = gk.slice(0, sep) as SinkKind;
    const target = gk.slice(sep + 1);

    // 多源 BFS：depth 0＝终点宿主本身；每个节点记住第一条到达它的边＝最短路径树（可达集要能还原成路径）
    const seen = new Map<string, { depth: number; parent: string | null; via: 'calls' | 'triggers' | null }>();
    let queue = hosts.map((h) => h.key);
    let depth = 0;
    let overflow = false;
    for (const k of queue) seen.set(k, { depth: 0, parent: null, via: null });
    while (depth < L.maxDepth) {
      const next: string[] = [];
      for (const k of queue) {
        for (const e of rev.get(k) ?? []) {
          if (seen.has(e.from)) continue;
          if (seen.size >= L.maxNodes) {
            overflow = true;
            break;
          }
          if (!nodes.has(e.from)) continue;
          seen.set(e.from, { depth: depth + 1, parent: k, via: e.kind });
          next.push(e.from);
        }
        if (overflow) break;
      }
      if (overflow || next.length === 0) break;
      queue = next;
      depth++;
    }

    const members: FlowMember[] = [...seen.entries()]
      .map(([k, s]) => {
        const n = nodes.get(k);
        return n ? { key: k, name: n.name, file: n.file, line: n.line, depth: s.depth, parent: s.parent, via: s.via } : null;
      })
      .filter((x): x is FlowMember => !!x)
      .sort((a, b) => a.depth - b.depth || a.file.localeCompare(b.file) || a.line - b.line);

    // 单点不成链：只有终点自己、没人走它，就不值得占一个元素
    if (members.length < 2) continue;

    const hostKeys = new Set(hosts.map((h) => h.key));
    const entries = [
      ...new Set(
        edges
          .filter((e) => e.kind === 'triggers' && hostKeys.has(e.to) && e.label)
          .map((e) => `${e.label} → ${nodes.get(e.to)?.name ?? e.to}`),
      ),
    ];

    const stateGroups =
      sinkKind === 'state'
        ? hosts
            .map((h) => ({
              host: h.key,
              line: h.line,
              flags: [...new Set((sinks.get(h.key) ?? []).filter((s) => s.kind === 'state').map((s) => s.target))].sort(),
            }))
            .filter((g) => g.flags.length >= 2)
        : [];

    flows.push({
      sinkKind,
      target,
      sinks: hosts.sort((a, b) => a.line - b.line),
      members: members.slice(0, L.maxMembers),
      entries,
      stateGroups,
      truncated: overflow || members.length > L.maxMembers,
    });
  }

  // 截断集合必须**稳定**：按 (终点类别, 终点标识) 字典序入选，成员数只影响展示顺序（读侧自己重排）。
  // 按成员数排序截断的实测后果：同一段代码连跑两次，added 5／removed 5——大链挤掉小链，
  // 链 diff 从此没人敢信。宁可多占几个元素，也不能让"谁入选"随代码微变而抖动。
  // @ctl M05 E-9173 入选排序 · codemap shell why E-9173 @ctl-end
  return flows
    .sort((a, b) => a.sinkKind.localeCompare(b.sinkKind) || a.target.localeCompare(b.target))
    .slice(0, L.maxFlows);
}

/** 一条链的稳定 ref 后缀：终点类别＋终点标识（同名链重跑幂等，不会越跑越多） */
export function flowRefSuffix(f: Flow): string {
  return `flow:${f.sinkKind}:${f.target.replace(/[^A-Za-z0-9_.-]/g, '_')}`;
}
