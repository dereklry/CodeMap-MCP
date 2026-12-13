/**
 * 约束框架表（v3 外壳，2026-10-26）：20 个模型的**机读浓缩**——申报外壳（`codemap shell`）与
 * 中央判定之间的唯一映射表。
 *
 * 立论（设计-约束闭环v3 §3-A1）：
 *   - 壳是**协议**（壳块＋@ctl 标注行），判定是**中央唯一源**：核验复用 `models.ts` 的
 *     `collectModelFacts`（与 extract 同一套）；本表只给"每个模型长什么样、缺哪端算 drift、
 *     哪些反例不算"——**外壳绝不手抄判定**。
 *   - 覆盖 M01–M20：collector 未落地的模型也能被申报（`implemented:false`→只做词法级核验，
 *     不出结构事实，诚实标注"待做模型"）。
 *   - label/invariant 对已实现模型 **import 自 MODEL_META**（不复制）；待做的用本表字面量。
 *   - kind 模板只用现有 6 基础类（目录 §6 纪律：新 kind 等模型实例被确认后再注册）。
 *
 * 防漂移：shell-smoke 断言 `FRAMEWORK 键集合 ⊇ MODEL_META 键集合` 且 frameworkHash 稳定；
 * 目录是全文，本表是浓缩——不一致时报错，不自动改。
 */

import { createHash } from 'node:crypto';
import { MODEL_META, type ModelId } from './models.js';

/** 目录全 20 模型 id（models.ts 的 ModelId 只覆盖已实现的 10 个，不动它） */
export type AllModelId =
  | 'M01' | 'M02' | 'M03' | 'M04' | 'M05' | 'M06' | 'M07' | 'M08' | 'M09' | 'M10'
  | 'M11' | 'M12' | 'M13' | 'M14' | 'M15' | 'M16' | 'M17' | 'M18' | 'M19' | 'M20';

export const ALL_MODEL_IDS: AllModelId[] = (
  ['M01','M02','M03','M04','M05','M06','M07','M08','M09','M10',
   'M11','M12','M13','M14','M15','M16','M17','M18','M19','M20'] as AllModelId[]
);

export type FrameworkKind6 = 'ORDER' | 'BOUND' | 'GUARD' | 'VERSION' | 'IDEMPOTENT' | 'POLICY';

export interface FrameworkEntry {
  label: string;
  invariant: string;
  /** 申报落库用的基础 kind 模板（declare 的 6 类之一） */
  kind: FrameworkKind6;
  /** collector 已实现（判定走同源 facts）；false＝待做模型，只做词法核验 */
  implemented: boolean;
  /** 词法特征：文件文本里一条都没有 → drift「形态特征消失」 */
  trigger: RegExp[];
  /** 绑定判据（一句话，随 drift 明细输出） */
  binding: string;
  /** 对端要求（一句话；implemented 模型的核验规则在 shell.ts 按模型实现） */
  opposite: string;
  /** 反例浓缩（目录 §5.1，每条 ≤40 字，写标注前先看） */
  negatives: string[];
  /** 核验/事实摘要读哪些 ModelFacts 数组（implemented 才有；名字对齐 ModelFacts 键） */
  factKeys: Array<keyof import('./models.js').ModelFacts>;
}

/** 已实现模型：label/invariant 一律从 MODEL_META 取（唯一源） */
const meta = (id: ModelId) => MODEL_META[id];

export const FRAMEWORK: Record<AllModelId, FrameworkEntry> = {
  M01: {
    ...meta('M01'), kind: 'GUARD', implemented: true,
    trigger: [/=\s*\(\s*[\w.$]+\s*===/, /\bcase\s+['"`]/],
    binding: '同一判别式 d + 同一组 flag（≥2）',
    opposite: '每个读者各有 if 守卫；新增/删状态要同步所有读者与 CSS',
    negatives: ['单 flag 布尔不算互斥组', '没有读者的组不建'],
    factKeys: ['groups', 'reads'],
  },
  M02: {
    ...meta('M02'), kind: 'ORDER', implemented: true,
    trigger: [/addEventListener\s*\(/, /\.on\s*\(\s*['"`]/],
    binding: '同一事件目标 + 同一组模式变量/层叠属性',
    opposite: '≥2 个 handler 重叠时才成立；guard/stopPropagation 定谁赢',
    negatives: ['不同目标上的 handler 不构成仲裁'],
    factKeys: ['eventHandlers'],
  },
  M03: {
    ...meta('M03'), kind: 'GUARD', implemented: true,
    trigger: [/querySelectorAll\s*\(/, /appendChild\s*\(/],
    binding: '同一资源/key；源≠目标容器；函数内有 dataset/data-*',
    opposite: '搬前清目标层 + 源空早退 + 搬入，三条缺一报缺口',
    negatives: ['create/destroy 同处配对的不算搬移'],
    factKeys: ['domQueries', 'domAppends', 'domClears', 'domEarly', 'keySymbols'],
  },
  M04: {
    ...meta('M04'), kind: 'GUARD', implemented: true,
    trigger: [/if\s*\(\s*!/, /\.length\s*[<>=!]/],
    binding: '同一 x；guard 在 use 前；x 来自调用/查询',
    opposite: 'guard 之后同作用域必须有对被保护值的 use',
    negatives: ['通用 `if (!r) return` 判空不报', 'guard 后不再用 x 不算'],
    factKeys: ['guards', 'identReads'],
  },
  M05: {
    ...meta('M05'), kind: 'ORDER', implemented: true,
    trigger: [/\.sort\s*\(/],
    binding: '同一表达式链/同一变量（sort 落在消费接收者内）',
    opposite: '消费点：slice(0 / [0] / at(0 / find / shift',
    negatives: ['render*/draw*/display* 展示排序不报'],
    factKeys: ['sorts', 'consumes'],
  },
  M06: {
    label: '夹取/上限', invariant: 'BOUND', kind: 'BOUND', implemented: false,
    trigger: [/Math\.(min|max)\s*\(/, /\.slice\s*\(\s*0\s*,/, /\bMAX_[A-Z_]+\b/],
    binding: '同一常量/参数',
    opposite: '常量被 UI/文档/测试共享才算契约（半实现：缺常量对端判定）',
    negatives: ['布局里的 Math.min 只是计算，不是上限契约'],
    factKeys: [],
  },
  M07: {
    label: '去重/唯一', invariant: 'UNIQUE', kind: 'IDEMPOTENT', implemented: false,
    trigger: [/new\s+(Set|Map)\s*\(/, /INSERT\s+OR\s+IGNORE/, /UNIQUE\b/],
    binding: '同一 key 表达式',
    opposite: '去掉去重＝重复行/节点',
    negatives: ['日志用 Set 不算数据唯一性'],
    factKeys: [],
  },
  M08: {
    ...meta('M08'), kind: 'POLICY', implemented: true,
    trigger: [/\.set\s*\(/, /\.get\s*\(/, /statSync|\.stat\s*\(/],
    binding: '同符号 cache.set 字段 vs cache.get 后 guard 字段',
    opposite: 'guard 字段必须以写点为准（mtime+size 齐，只 mtime 报缺）',
    negatives: ['无 stat 的纯 memo 缓存不算失效契约'],
    factKeys: ['cacheHits', 'cacheStores'],
  },
  M09: {
    label: '默认/回退', invariant: 'DEFAULT', kind: 'POLICY', implemented: false,
    trigger: [/\|\|\s*\{/, /\?\?/, /\|\|\s*['"\[]/],
    binding: '同一 key/字段 + 默认字面量',
    opposite: '两处默认要同步；与读者假设一致',
    negatives: ['单处 || 兜底、无第二个读者不算'],
    factKeys: [],
  },
  M10: {
    ...meta('M10'), kind: 'POLICY', implemented: true,
    trigger: [/localStorage\.(setItem|getItem)/, /\.style\.\w+\s*=/],
    binding: '同一 RHS 标识符集合（≥2 sink）；或同一 state 名被 setItem 读',
    opposite: 'state+DOM / state+storage 至少两端在场',
    negatives: ['一次性开关只存 storage、无内存镜像不算'],
    factKeys: ['dualWrites', 'storageWrites'],
  },
  M11: {
    ...meta('M11'), kind: 'ORDER', implemented: true,
    trigger: [/(?:\w+\.)?on\s*\(\s*['"`]/],
    binding: '同一注册点：disposer 收集方式（push/assign/return）',
    opposite: '卸载路径上有对应清理调用',
    negatives: ['一次性脚本的全局 on 无生命周期可谈'],
    factKeys: ['disposers'],
  },
  M12: {
    label: '重入/抑制', invariant: 'GESTURE/STATE', kind: 'GUARD', implemented: true,
    trigger: [/(?:suppress|reentr|inflight|busy)\w*\s*=\s*(true|!)/i],
    binding: '同一 flag：置位→异步→finally 清除',
    opposite: 'handler 先查 flag；漏清除＝后续操作失效',
    negatives: ['L1 手写的 GESTURE/STATE 不与申报重复'],
    factKeys: ['reentrant'],
  },
  M13: {
    label: '快照-恢复', invariant: 'STATE', kind: 'ORDER', implemented: false,
    trigger: [/\b(?:prev|old|backup)\w*\s*=/i],
    binding: '同一变量；所有退出路径（含早退/异常）',
    opposite: '恢复行必须覆盖每个 return/throw',
    negatives: ['纯计算临时变量不算状态快照'],
    factKeys: [],
  },
  M14: {
    label: '发布-订阅', invariant: 'PROTOCOL', kind: 'POLICY', implemented: false,
    trigger: [/\.emit\s*\(\s*['"`]/, /new\s+CustomEvent\s*\(\s*['"`]/, /addEventListener\s*\(\s*['"`]/],
    binding: '同一事件名字符串',
    opposite: 'emit/on 成对；改名＝静默断链',
    negatives: ['已有 triggers 边的不重复申报'],
    factKeys: [],
  },
  M15: {
    ...meta('M15'), kind: 'POLICY', implemented: true,
    trigger: [/(?:localStorage|sessionStorage)\.(?:get|set|remove)Item/, /\w*[Kk]ey\s*\(/],
    binding: '同一键表达式文本（posKey() / 前缀串）',
    opposite: '读写成对；`*Key()` 构造器一侧缺失也报',
    negatives: ['只写不读的一次性值不算协议'],
    factKeys: ['keyUses', 'keyBuilders'],
  },
  M16: {
    ...meta('M16'), kind: 'POLICY', implemented: true,
    trigger: [/classList\.(add|remove|toggle)\s*\(/],
    binding: '同一类名 + 同一元素/body',
    opposite: 'CSS 端 `.x`/`body.x` 在场（跨语言，编译器不检查）',
    negatives: ['只配动画的通用/瞬态类（dragging）降权', '跨行选择器宁漏'],
    factKeys: ['classWrites', 'cssClasses'],
  },
  M17: {
    label: '序列化边界', invariant: 'FORMAT', kind: 'POLICY', implemented: false,
    trigger: [/JSON\.(parse|stringify)\s*\(/, /structuredClone\s*\(/],
    binding: '同一字段清单',
    opposite: '序列化/反序列化成对；丢字段＝读回 undefined',
    negatives: ['只为打日志的 stringify 不算'],
    factKeys: [],
  },
  M18: {
    label: '类型穷尽', invariant: 'EXHAUSTIVE', kind: 'GUARD', implemented: false,
    trigger: [/\bswitch\s*\(/, /case\s+['"`\w]/],
    binding: '同一 discriminant/union',
    opposite: '新增成员＝漏分支；default 会吞掉提醒',
    negatives: ['无 union 类型对照的 switch 只给提示'],
    factKeys: [],
  },
  M19: {
    label: '开关扇出', invariant: 'POLICY/单一事实源', kind: 'POLICY', implemented: true,
    trigger: [/\.\w+\s*(?:if|&&|\?)/],
    binding: '同一 flag/config 名',
    opposite: '被 ≥3 处读才候选（只数**项目级可变绑定**的读者：const 配置对象/局部变量不算，宁漏不误）',
    negatives: ['单点读的配置不算全局开关'],
    factKeys: [],
  },
  M20: {
    label: '初始化顺序', invariant: 'ORDER', kind: 'ORDER', implemented: false,
    trigger: [/^(?:const|let)\s+\w+\s*=\s*\w+/m],
    binding: '同一符号 + 顶层声明顺序',
    opposite: '后声明先使用＝TDZ/undefined 风险',
    negatives: ['函数体内的顺序不在本模型（只做模块顶层）'],
    factKeys: [],
  },
};

/** 框架版本哈希：登记表 `framework` 字段与 sync 对账用（判定/触发词变了→哈希变→整张表标 stale） */
export function frameworkHash(): string {
  const canon = ALL_MODEL_IDS.map((id) => {
    const e = FRAMEWORK[id];
    return `${id}|${e.label}|${e.invariant}|${e.kind}|${e.implemented ? 1 : 0}|${e.trigger.map((r) => r.source).join(',')}`;
  }).join(';');
  return createHash('sha1').update(canon).digest('hex').slice(0, 7);
}

/** 已实现的 10 个（判定同源）；其余 10 个走词法核验 + 诚实"待做模型" */
export function isImplementedModel(id: string): id is ModelId {
  return id in MODEL_META;
}
