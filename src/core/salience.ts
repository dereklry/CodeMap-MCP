// codemap-shell v1 · models:auto · framework:161066a
/**
 * salience（P1′ 核心）：一个改动点上「该看哪几条」的分级——必看 / 该看 / 可选 / 未登记。
 *
 * 为什么需要它（实测依据，不是猜想）：评分标准 §6.1 的会话基线里，
 * 「该调没调」只有 3%（事件时间口径 0），而「调了、但调的是别的文件/符号」占 67%，
 * 针对本段的 11 次调用 0 次把该段约束带全。也就是说缺的不是「想不想起来调」，
 * 是**调回来之后那一堆里哪几条值得看**。823 条约束平铺给 AI ＝ 没有约束。
 *
 * 命名说明（重要，别改回去）：设计稿 v2 §5.3 把这块叫 `attention`，但这个名字在本仓已被占用两次——
 *   ① 约束正文字段「改前注意」（types.ts 的 attention 字段、bugfix_record 的 attention 参数）
 *   ② curation 的 watch/normal/muted/hidden（collab.ts / elements.ts setCuration）
 * 再第三个意思必混（render/卡头/查询三处都读这两个）。故模块与类型叫 **salience**，
 * **对外中文输出仍是「必看/该看/可选/未登记」**——设计稿的语言，不改口径。
 *
 * 纪律：
 *   1. 纯确定性，不调 LLM，不读文件（数据由调用方喂进来）。
 *   2. 分级只回答「值不值得看」，**永远不判「改得对不对」**（判定是 constraint_check 的活）。
 *   3. intent 只做**排序加权**，不改变「有没有」——不因为选了 ui 就把数据类规则藏掉。
 *   4. 「未登记」≠「安全」：没有约束也不写"没问题"，写"未登记（不代表没有）"。
 */

export type Salience = 'must' | 'should' | 'optional';
export type Intent = 'behavior' | 'ui' | 'data' | 'rename' | 'test';

export const INTENTS: Intent[] = ['behavior', 'ui', 'data', 'rename', 'test'];

export const SALIENCE_LABEL: Record<Salience, string> = {
  must: '必看',
  should: '该看',
  optional: '可选',
};

/**
 * 展示预算（C5 折叠，2026-10-26 第二轮）：`totalCap` 是**全文行**的总席位数（必看＋该看），
 * 不是"必看 3 ＋ 该看 3＝6"。§8 的噪声目标是「必看+该看 ≤3 条」，而 v2 §5.3 又写「必看 1–3、该看最多 3」，
 * 两条放在一起上限就是 6——这个矛盾由折叠解决：**全文行封顶 totalCap，超出的降级成「紧凑行」**
 * （只给 kind＋E 号，仍在卡上、仍能点开），再超出的折成计数。
 *
 * 三条硬规矩：
 *   1. 必看先占席，且**永远不会因为该看而消失**；必看自己超 mustCap 的部分降为紧凑行（不丢 E 号）。
 *   2. 该看永远不整段消失：哪怕必看占满席位，也至少留一行紧凑该看（否则读者会以为"没有相邻风险"）。
 *   3. 折叠必须**可展开**：紧凑行给出 E 号与展开方式；不写"未截掉"这种假话（以前那张卡是假话）。
 */
export interface FoldPolicy {
  /** 全文行总席位（必看＋该看） */
  totalCap: number;
  /** 必看全量展开的上限；超过降为紧凑行，E 号不丢 */
  mustCap: number;
  /** 紧凑行最多列几个 E 号（再多只给计数） */
  compactMax: number;
}

export const FOLD: FoldPolicy = { totalCap: 3, mustCap: 3, compactMax: 4 };

/** 兼容旧名（render/自检曾用 CAP 表示"必看 3 / 该看 3"） */
export const CAP = { must: FOLD.mustCap, should: FOLD.totalCap } as const;

export interface Selection {
  /** 全量展开的必看（带理由），≤ mustCap */
  must: GradeItem[];
  /** 全量展开的该看，与必看合计 ≤ totalCap */
  should: GradeItem[];
  /** 超出席位的必看：只给 kind＋E 号 */
  compactMust: GradeItem[];
  /** 超出席位的该看：只给 kind＋E 号 */
  compactShould: GradeItem[];
  /** 连紧凑行都放不下的条数（如实计数，不假装送达） */
  hiddenMust: number;
  hiddenShould: number;
}

/**
 * 选哪几条上屏。**纯函数**：渲染与送达自检共用同一个选择器，
 * 否则"量尺"与"卡"各写一份上限，两边永远对不上（这是上一轮 `folded-by-cap×8` 的根源：
 * 自检里写死 {must:3, should:3}，而卡上到底给几条没人在同一个地方定义）。
 */
export function selectShown(r: Pick<SalienceResult, 'must' | 'should'>, policy: FoldPolicy = FOLD): Selection {
  const totalCap = Math.max(1, policy.totalCap);
  const mustCap = Math.max(0, Math.min(policy.mustCap, totalCap));
  const compactMax = Math.max(0, policy.compactMax);

  const must = r.must.slice(0, mustCap);
  const restShouldSlots = Math.max(0, totalCap - must.length);
  // 该看席位＝剩余席位；但**必看占满时仍留 1 行紧凑该看**（见规矩 2），所以这里只限制"全文"行
  const should = r.should.slice(0, Math.min(3, restShouldSlots));

  const compactMust = r.must.slice(mustCap, mustCap + compactMax);
  const compactShould = r.should.slice(should.length, should.length + compactMax);
  return {
    must,
    should,
    compactMust,
    compactShould,
    hiddenMust: Math.max(0, r.must.length - must.length - compactMust.length),
    hiddenShould: Math.max(0, r.should.length - should.length - compactShould.length),
  };
}

/** 某条目在这张卡上的呈现方式：full＝全文行；compact＝只给 kind＋E 号；hidden＝没上屏 */
export function showModeOf(sel: Selection, item: GradeItem): 'full' | 'compact' | 'hidden' {
  if (sel.must.includes(item) || sel.should.includes(item)) return 'full';
  if (sel.compactMust.includes(item) || sel.compactShould.includes(item)) return 'compact';
  return 'hidden';
}


/** 一条约束（调用方从库里取好字段喂进来） */
export interface ConstraintFacts {
  eid: number;
  kind: string;
  statement: string;
  site: string;
  /** bugfix（L1 事故）/ auto / infer / declared */
  tier: string;
  /** code / comment / declared / bugfix / infer */
  basis?: string;
  /** inferred / exact … */
  confidence?: string;
  symptom?: string;
  commit?: string;
  /** 约束正文里的「改前注意」——与本模块同名不同义，原样带出不参与分级 */
  attention?: string;
  tests?: string[];
  testsAssert?: string[];
  contract?: 'caller' | 'callee';
  /** 现行状态（constraint-status 给的） */
  state?: 'ok' | 'changed' | 'stale' | 'unknown';
  /** 规则长在谁身上：own＝就在你要改的点上；neighbor＝别处的规则 */
  scope: 'own' | 'neighbor';
  /** neighbor 时它所在的元素名 */
  on?: string;
}

/** 一个共享值整体（zone）——它不是约束，但同样是「改前该看的东西」 */
export interface ZoneFacts {
  model: string;
  label: string;
  invariant: string;
  value: string[];
  statement: string;
  writer: string;
  /** 被问的这个符号是不是该 zone 的写者 */
  isWriter: boolean;
  sites: number;
}

/** 分级要用的现场事实（由 preflight 从 zone/sinks/impact 汇总，本模块自己不查库） */
export interface SalienceCtx {
  symbolName: string;
  /** 该符号是否站在写路径上（code_symbol.sinks 非空） */
  writePath: boolean;
  /** 依赖它的元素数（入边；判跨文件契约是否有下游） */
  dependents: number;
  /** 焦点文件与行：只用于规则⑪（同文件但离得很远的"该看"降级） */
  focusFile?: string | null;
  focusLine?: number | null;
}

export interface Graded extends ConstraintFacts {
  salience: Salience;
  /** 命中了哪条规则（①–⑩ 编号写进理由，便于复算与追问） */
  reasons: string[];
}

export interface GradedZone extends ZoneFacts {
  salience: Salience;
  reasons: string[];
}

/** 卡上的一个条目：一条约束，或一个共享值整体 */
export type GradeItem = Graded | GradedZone;

export interface SalienceResult {
  must: GradeItem[];
  should: GradeItem[];
  optional: GradeItem[];
  /** 未登记：整个点上没有任何约束也没有 zone（不等于安全） */
  unregistered: boolean;
}

/**
 * 结构性不变量（v2 §5.3 规则② 列的五种）：写者破了它＝整组行为坏，不是局部。
 * `cache-consistency` 归进 consistency 家族一起算（同一句话的两种写法：M08 的失效应与写入集合一致）。
 */
const MUST_INVARIANTS = new Set(['exactly-one', 'cardinality', 'order', 'lifecycle', 'consistency', 'cache-consistency']);

/** 高价值 kind（与评分标准 C2 的口径一致）：ORDER/BOUND/VERSION/IDEMPOTENT */
const HIGH_VALUE_KINDS = new Set(['ORDER', 'BOUND', 'VERSION', 'IDEMPOTENT']);
/** v2 规则⑤ 的"精确 L2 且形态类" */
const SHAPE_KINDS = new Set(['ORDER', 'BOUND', 'GUARD']);

/**
 * 一条约束定级（按 v2 §5.3 的顺序，命中即停）：
 *   必看 ①L1 ③VERSION/IDEMPOTENT 落在写路径 ④跨文件契约提供方且有依赖方
 *   该看 ⑤精确 L2 且 kind ∈ ORDER/BOUND/GUARD ⑦有受影响测试
 *   可选 ⑧inferred ⑨纯注释 POLICY ⑩无测试引用
 * 规则②⑥是 zone 维度（写者/读者），见 gradeZone。
 */
export function gradeConstraint(c: ConstraintFacts, ctx: SalienceCtx): Graded {
  const reasons: string[] = [];
  const inferred = c.confidence === 'inferred' || c.tier === 'infer';
  const hasTest = (c.tests?.length ?? 0) > 0;
  const hasAssert = (c.testsAssert?.length ?? 0) > 0;

  // ① L1 事故：真实 bug 换来的规则，永远必看
  if (c.tier === 'bugfix') {
    reasons.push('①L1 事故（真实修复换来的规则）');
    return { ...c, salience: 'must', reasons };
  }
  // ③ 版本/幂等落在写路径上：改这里＝改写入协议
  if ((c.kind === 'VERSION' || c.kind === 'IDEMPOTENT') && ctx.writePath && c.scope === 'own') {
    reasons.push(`③${c.kind} 落在写路径（该符号有写出终点）`);
    return { ...c, salience: 'must', reasons };
  }
  // ④ 契约提供方且有人依赖：改了会把下游改坏（callee＝对外承诺）
  if (c.contract === 'callee' && ctx.dependents > 0 && c.scope === 'own') {
    reasons.push(`④跨文件契约提供方（${ctx.dependents} 个依赖方按现行承诺写）`);
    return { ...c, salience: 'must', reasons };
  }
  // 形态消失/实现已变：规则还挂着但代码已经不满足了——这是必须当面说的
  if (c.state === 'stale' || c.state === 'changed') {
    reasons.push(c.state === 'stale' ? '②形态已消失（规则在，代码不在）' : '②实现已变（需人确认是否有意）');
    return { ...c, salience: 'must', reasons };
  }
  // ⑤ 精确 L2（非推断）且属形态类
  if (!inferred && SHAPE_KINDS.has(c.kind)) {
    reasons.push(`⑤精确 L2·形态类（${c.kind}）`);
    if (hasTest) reasons.push('⑦有测试引用');
    if (hasAssert) reasons.push('⑦有断言级证据');
    return { ...c, salience: 'should', reasons };
  }
  // ⑧ 推断来的：只提示，不当规则用
  if (inferred) {
    reasons.push('⑧推断得出（未经现场核验）');
    return { ...c, salience: 'optional', reasons };
  }
  // ⑨ 纯注释 POLICY：说明性，不是结构约束
  if (c.kind === 'POLICY' && (c.basis === 'comment' || c.basis === 'declared')) {
    reasons.push('⑨注释/声明性 POLICY（无对应形态）');
    return { ...c, salience: 'optional', reasons };
  }
  // ⑦ 有测试或断言的其它 kind → 至少该看
  if (hasAssert || (hasTest && HIGH_VALUE_KINDS.has(c.kind))) {
    reasons.push(hasAssert ? '⑦有断言级证据' : '⑦高价值 kind 且有测试引用');
    return { ...c, salience: 'should', reasons };
  }
  // ⑩ 其余：没有测试引用的普通 L2，折成计数
  reasons.push(hasTest ? '有测试引用但非形态类' : '⑩无测试引用');
  return { ...c, salience: 'optional', reasons };
}

/**
 * 一个共享值整体定级：
 * 写者 + 结构性不变量 → 必看（②）；读者 → 该看（⑥）；其余（纯展示步骤）→ 可选。
 */
export function gradeZone(z: ZoneFacts, ctx: SalienceCtx): GradedZone {
  const reasons: string[] = [];
  if (z.isWriter && MUST_INVARIANTS.has(z.invariant)) {
    reasons.push(`②该符号是 ${z.model} 写者·不变量 ${z.invariant}`);
    return { ...z, salience: 'must', reasons };
  }
  if (!z.isWriter) {
    reasons.push(`⑥${z.model} 读者/参与者（${ctx.symbolName} 不写它，但改它会断这一组）`);
    return { ...z, salience: 'should', reasons };
  }
  reasons.push(`写者·不变量 ${z.invariant}（非结构性，属局部风险）`);
  return { ...z, salience: 'optional', reasons };
}

/**
 * intent 排序加权（**只改先后，不改有无**）：值越高越靠前。
 * 加在 salience 之后（同级内部排序），所以必看永远是必看。
 */
export function intentWeight(g: Graded | GradedZone, intent?: Intent): number {
  if (!intent) return 0;
  let w = 0;
  const kind = (g as Graded).kind ?? '';
  const model = (g as GradedZone).model ?? '';
  const invariant = (g as GradedZone).invariant ?? '';
  switch (intent) {
    case 'behavior':
      if ((g as Graded).tier === 'bugfix') w += 8;
      if (g.salience === 'must') w += 4;
      if (['ORDER', 'GUARD', 'FRAME', 'STATE', 'PRIORITY'].includes(kind)) w += 3;
      break;
    case 'ui':
      if (['M01', 'M02', 'M03', 'M16'].includes(model)) w += 8;
      if (['FRAME', 'GESTURE', 'PRIORITY'].includes(kind)) w += 5;
      if (invariant === 'protocol') w += 3;
      break;
    case 'data':
      if (['M10', 'M15', 'M08'].includes(model)) w += 6;
      if (['VERSION', 'IDEMPOTENT', 'BOUND'].includes(kind)) w += 5;
      break;
    case 'rename':
      if ((g as Graded).contract) w += 8;
      if (kind === 'VERSION' || invariant === 'protocol') w += 5;
      break;
    case 'test':
      if ((g as Graded).testsAssert?.length) w += 8;
      else if ((g as Graded).tests?.length) w += 3;
      if ((g as Graded).state === 'stale' || (g as Graded).state === 'changed') w += 4;
      break;
  }
  return w;
}

/** 同级的稳定排序：intent 权重 → 高价值 kind → E 号（可复算，不看长度） */
function stableSort(arr: GradeItem[], intent?: Intent): GradeItem[] {
  return arr.sort(
    (a, b) =>
      intentWeight(b, intent) - intentWeight(a, intent) ||
      (HIGH_VALUE_KINDS.has((a as Graded).kind ?? '') ? 0 : 1) - (HIGH_VALUE_KINDS.has((b as Graded).kind ?? '') ? 0 : 1) ||
      (((a as Graded).eid ?? 0) as number) - (((b as Graded).eid ?? 0) as number),
  );
}

/** 规则⑪ 的门槛：同文件、距焦点超过这么多行的"该看"降级成可选（2026-10-27 晚，体感） */
export const FAR_LINES = 200;

/** 从 `file:line` 里取行号 */
function lineOfSite(site: string | undefined): number | null {
  const m = /:(\d+)\s*$/.exec(site ?? '');
  return m ? Number(m[1]) : null;
}

/**
 * **规则⑪：同文件但离焦点 >200 行的"该看"降为可选**（2026-10-27 晚加，体感优先）。
 * 为什么：实测 `preflight("bindDrag")` 的"该看"里混进 `web2d:572` 那条 BOUND——隔了 512 行、
 * 在另一个函数上。等级没错（它确实是精确 L2 形态类），但**"改这里会不会让它变"这个问题的答案几乎必然是"不会"**，
 * 而每一行都在花读者的注意力。降级不是判它不重要，是把它从"改前必读"挪到"顺带一看"（可选里仍可查）。
 * **只降 should**：必看（L1/写者/写路径/契约）不受距离影响——那几条是"改这里就会坏"。
 */
function demoteFarShould(items: GradeItem[], ctxFile: string | null | undefined, ctxLine: number | null | undefined): GradeItem[] {
  if (!ctxFile || ctxLine == null) return items;
  for (const it of items) {
    if (it.salience !== 'should') continue;
    const site = (it as Graded).site;
    if (!site) continue;
    const ln = lineOfSite(site);
    if (ln == null) continue;
    const f = String(site).replace(/:\d+\s*$/, '').replace(/\\/g, '/');
    if (!(f === ctxFile || f.endsWith('/' + ctxFile))) continue;
    if (Math.abs(ln - ctxLine) <= FAR_LINES) continue;
    it.salience = 'optional';
    (it as Graded).reasons = [...((it as Graded).reasons ?? []), `⑪同文件但离焦点 ${ln > ctxLine ? '+' : ''}${ln - ctxLine} 行（>${FAR_LINES}，降为可选）`];
  }
  return items;
}

/**
 * 汇总分级。constraints 与 zones 一起进桶，输出按级分好、级内排好序。
 * 调用方负责截断展示；这里只做「谁进哪个桶」，不做「给几条」。
 */
export function gradeAll(
  constraints: ConstraintFacts[],
  zones: ZoneFacts[],
  ctx: SalienceCtx,
  intent?: Intent,
): SalienceResult & { items: GradeItem[] } {
  const cs = constraints.map((c) => gradeConstraint(c, ctx));
  const zs = zones.map((z) => gradeZone(z, ctx));
  const all: GradeItem[] = demoteFarShould([...cs, ...zs], ctx.focusFile, ctx.focusLine);
  const must = stableSort(all.filter((x) => x.salience === 'must'), intent);
  const should = stableSort(all.filter((x) => x.salience === 'should'), intent);
  const optional = stableSort(all.filter((x) => x.salience === 'optional'), intent);
  return { must, should, optional, unregistered: !all.length, items: all };
}
