/**
 * 代码模型扫描（v0）：把"模型目录"落成可解释的 fact collector。
 *
 * 立论（2026-10-24 用户）：代码千变万化，但原子不多（赋值/读/分支/循环/调用/await/return）；
 * 约束不在原子上，在"**同一个绑定贯穿多个站点**"上。所以一个模型 =
 *   原子序列 + 槽位绑定（同一变量/字符串/选择器）+ 终点（写库/DOM/存储/共享状态/输出）。
 *
 * v0 只做两个已经有真实事故样本的模型：
 *   M01 状态机/互斥：同一写者里成组 `flag = (d === 'x')`，读者各自 if → exactly-one。
 *       样本：web2d 的 MOVE_MODE / MOVE_ANCHOR / EDIT_MODE（E-6634）。
 *   M16 JS↔CSS 类协议：`classList.add/toggle('x')` ↔ CSS 的 `.x` / `body.x`。
 *       样本：body.anchor-mode 控制锚点能否收点击（E-6634 的跨语言那一半）。
 *
 * 纪律：
 *   1. 只报"能说出改哪一处、哪一处会坏"的实例；没有读者/没有 CSS 对端的组不建 zone。
 *   2. 输出单位是**范围**（写者+读者+跨语言站点），不是单行命中。
 *   3. 模型是数据：后续加 M03/M10 只加 collector 与 build 分支，不改抽取主干。
 */

import ts from 'typescript';

export type ModelId = 'M01' | 'M02' | 'M03' | 'M04' | 'M05' | 'M08' | 'M10' | 'M11' | 'M15' | 'M16';

export const MODEL_META: Record<ModelId, { label: string; invariant: string }> = {
  M01: { label: '状态机/互斥', invariant: 'exactly-one' },
  M02: { label: '仲裁/优先级', invariant: 'priority' },
  M03: { label: 'DOM 所有权/搬移', invariant: 'cardinality' },
  M04: { label: '守卫-使用', invariant: 'precondition' },
  M05: { label: '排序-消费', invariant: 'order' },
  M08: { label: '缓存-失效', invariant: 'cache-consistency' },
  M10: { label: '双写/镜像', invariant: 'consistency' },
  M11: { label: 'disposer 生命周期', invariant: 'lifecycle' },
  M15: { label: '字符串键协议', invariant: 'protocol' },
  M16: { label: 'JS↔CSS 类协议', invariant: 'protocol' },
};

export interface ZoneSite {
  file: string;
  line: number;
  /** 符号名；CSS 站点没有符号，留空 */
  symbol: string;
  role: 'writer' | 'reader' | 'css' | 'js' | 'step';
  /** 这一点上看到的守卫/用法原文（给 AI 判断"为什么它在依赖"） */
  note?: string;
  /** false＝只在别的符号的 zone 里作为"展示步骤"出现，不给这个符号自己挂一份
   *  （例：savePos 的持久镜像想列出所有 POS 写者，但 freezeLayout 并没有调 savePos） */
  attach?: boolean;
}

/** 一个 zone＝一个共享绑定上的全部站点；它是"需要特别注意的代码范围"，不是一行 */
export interface ModelZone {
  model: ModelId;
  label: string;
  /** 共享值/绑定：M01 是那组 flag；M16 是类名 */
  value: string[];
  invariant: string;
  statement: string;
  /** 写者符号 key（file#symbol） */
  writer: string;
  sites: ZoneSite[];
  score: number;
  confidence: 'inferred' | 'exact';
}

export interface FlagGroup {
  file: string;
  symbol: string;
  /** 判别式文本（`next` / `d`）；同一组 flag 必须共用它 */
  discriminant: string;
  /** 成组赋值的 flag（≥2 才成立） */
  flags: Array<{ name: string; line: number }>;
  kind: 'assign' | 'switch';
}

export interface FlagRead {
  file: string;
  symbol: string;
  line: number;
  flag: string;
  /** 所在 if 条件原文（"锚点优先"这种仲裁就写在这里） */
  guard?: string;
}

export interface ClassWrite {
  file: string;
  line: number;
  symbol: string;
  className: string;
}

export interface CssClass {
  file: string;
  line: number;
  className: string;
  /** 选择器原文（判断 `body.x` 这类模式类；不存全文，压到 120 字） */
  raw?: string;
}

export interface DomQuery {
  file: string;
  symbol: string;
  line: number;
  /** 源容器表达式：`bands` / `document` */
  sourceExpr: string;
  selector: string;
  /** 接住查询结果的变量名（`const bandsCards = [...]`） */
  varName?: string;
}

export interface DomAppend {
  file: string;
  symbol: string;
  line: number;
  /** 目标容器表达式：`free` */
  targetExpr: string;
}

export interface DomClear {
  file: string;
  symbol: string;
  line: number;
  targetExpr: string;
  prop: string;
}

export interface DomEarly {
  file: string;
  symbol: string;
  line: number;
  cond: string;
  varName?: string;
}

/**
 * M12：重入/抑制——同一个 flag 的"置位 → 异步窗口 → finally 清除"。
 * 为什么单独立事实而不是复用 reads：`reads` 只收项目级可变绑定的**读**，抓不到"设了没清"这种配对缺失；
 * 而这条模型的价值恰恰在**缺 finally**（＝后续操作永久失效）。
 */
export interface ReentrantFact {
  file: string;
  symbol: string;
  line: number;
  flag: string;
  /** 置位之后在同一函数体内有 await（＝真的有异步窗口） */
  hasAwait: boolean;
  /** try/finally 的 finally 里把同一 flag 清成 false */
  clearedInFinally: boolean;
}

/** M04：一条前置守卫（`if (!x) return` / `if (!x.length) return` …） */
export interface GuardFact {
  file: string;
  symbol: string;
  line: number;
  /** if 语句结束行：只有它之后的读才算"被保护的 use" */
  endLine: number;
  /** 被守卫的变量（`bandsCards`） */
  x: string;
  cond: string;
  /** x 的声明是否来自调用/查询（`querySelectorAll` / `.get()` / `.closest()`）——
   *  普通入参 `if (!xs.length) return` 太常见，不作为 M04 输出 */
  derived: boolean;
  /** 守卫检查的是集合空（`.length` / `.size`）——比单个 null 检查更值得报 */
  collection: boolean;
  /** x 来自 DOM 查询（querySelector / closest / getElementById） */
  dom: boolean;
}

/** M04：只收集"guard 变量"的读点，避免把整文件标识符都装进来 */
export interface IdentRead {
  file: string;
  symbol: string;
  line: number;
  name: string;
}

/** M05：一次 sort（接收者/被赋值变量） */
export interface SortFact {
  file: string;
  symbol: string;
  line: number;
  target: string;
  /** `const sorted = arr.sort(...)` 里的 sorted；直接链式时为空 */
  varName?: string;
  /** sort 调用在文件里的起止位置：用来判"消费点是不是这条链" */
  pos: number;
  end: number;
}

/** M05：sort 之后的消费点（slice(0, / [0] / at(0) / find / shift） */
export interface ConsumeFact {
  file: string;
  symbol: string;
  line: number;
  receiver: string;
  kind: 'slice0' | 'first' | 'at0' | 'find' | 'shift';
  /** 接收者表达式的起止位置：排序调用落在其中＝直接链式 */
  receiverStart: number;
  receiverEnd: number;
}

/** M08：一次缓存读（`const hit = cache.get(k)`）＋它后面的失效 guard */
export interface CacheHit {
  file: string;
  symbol: string;
  line: number;
  cache: string;
  /** `const hit = cache.get(...)` 的 hit；没有变量名时为空 */
  hitVar?: string;
  guardLine?: number;
  cond?: string;
  /** guard 里实际参与比较的字段（mtime / size） */
  fields: string[];
  /** 同符号里 statSync/stat 的行：缓存新鲜度的来源 */
  statLine?: number;
}

/** M08：一次缓存写（`cache.set(k, { mtime, size, lines })`） */
export interface CacheStore {
  file: string;
  symbol: string;
  line: number;
  cache: string;
  fields: string[];
}

/** M15：一次字符串键使用（localStorage/sessionStorage 的 get/set/remove） */
export interface KeyUse {
  file: string;
  symbol: string;
  line: number;
  kind: 'read' | 'write' | 'remove';
  /** 键表达式文本：`posKey()` / `'codemap:pos:'` */
  keyText: string;
  /** 键表达式是 `xxxKey()` 时的函数名 */
  keyName?: string;
}

/** M15：键构造器（`const posKey = () => ...`） */
export interface KeyBuilder {
  file: string;
  name: string;
  line: number;
}

/** M11：一次事件订阅（`ctx.on(...)`），以及它的 disposer 有没有被收集 */
export interface DisposerFact {
  file: string;
  symbol: string;
  line: number;
  /** `ctx.on` / `this.ctx.on` */
  callee: string;
  event: string;
  /** push(`disposers.push`)/assign(`disposeEv =`)/return(`return ctx.on`)/bare（裸调用） */
  collected: 'push' | 'assign' | 'return' | 'bare';
  /** 收集到的变量/数组名 */
  holder?: string;
  /** 找到的清理调用行（`disposeEv()` / `return disposers`） */
  cleanupLine?: number;
  /** 清理行所属符号（可能在另一个 dispose 函数里） */
  cleanupSymbol?: string;
}

/** M02：一个事件注册（谁在什么目标上听什么事件，第一道 guard 是什么，是否截断冒泡） */
export interface EventHandler {  file: string;
  symbol: string;
  line: number;
  event: string;
  /** 注册目标表达式：`el` / `$('#handles')` */
  target: string;
  /** 回调第一道 return guard 原文（`!dot || !MOVE_ANCHOR`） */
  guard?: string;
  /** stopPropagation / stopImmediatePropagation：它先接管，后面的层收不到 */
  stops: boolean;
}

/** M10：一次写入（同一 RHS 可能写进多个 sink） */
export interface DualWrite {
  file: string;
  symbol: string;
  line: number;
  kind: 'state' | 'dom';
  /** 写到哪里：`POS` / `el.style.transform` */
  target: string;
  /** RHS 里出现的标识符（去掉 stoplist），用来判"写的是不是同一份值" */
  rhsIds: string[];
}

/** M10b：state → localStorage 的持久化镜像 */
export interface StorageWrite {  file: string;
  symbol: string;
  line: number;
  /** setItem 的 key 表达式文本（可能是 `posKey()`） */
  keyText: string;
  /** 本符号读到的、属于共享状态的绑定名（如 POS） */
  stateReads: string[];
  /** 同文件里调用本符号的调用方（用来只把"真的会写这个 state 的调用方"挂成 step） */
  callers: string[];
}

export interface ModelFacts {
  groups: FlagGroup[];
  reads: FlagRead[];
  classWrites: ClassWrite[];
  cssClasses: CssClass[];
  domQueries: DomQuery[];
  domAppends: DomAppend[];
  domClears: DomClear[];
  domEarly: DomEarly[];
  /** 这个符号里出现过 `dataset.*` / `data-*`＝有稳定 key，才可能是"一个 key 一个节点"的所有权约束 */
  keySymbols: string[];
  dualWrites: DualWrite[];
  storageWrites: StorageWrite[];
  eventHandlers: EventHandler[];
  guards: GuardFact[];
  reentrant: ReentrantFact[];
  identReads: IdentRead[];
  sorts: SortFact[];
  consumes: ConsumeFact[];
  cacheHits: CacheHit[];
  cacheStores: CacheStore[];
  keyUses: KeyUse[];
  keyBuilders: KeyBuilder[];
  disposers: DisposerFact[];
}

export interface CollectInput {
  file: string;
  sf: ts.SourceFile;
  /** 本文件符号（行范围）：用来把站点归到最内层符号；reads/calls 供 M10b 判断镜像与调用方 */
  symbols: Array<{ name: string; line: number; endLine: number; reads?: string[]; calls?: string[] }>;
  /** 项目级可变绑定（顶层 let/var）：只有它们才可能是"共享状态" */
  mutable: Set<string>;
  /** 项目级数据绑定（顶层 const/let/var 减去函数符号）：M10 的双写/镜像看它 */
  dataNames: Set<string>;
  /** HTML 原文（有 <style> 才传）：M16 的 CSS 端 */
  html?: string;
}

const ASSIGN_OPS = new Set([
  ts.SyntaxKind.EqualsToken,
  ts.SyntaxKind.PlusEqualsToken,
  ts.SyntaxKind.MinusEqualsToken,
  ts.SyntaxKind.AsteriskEqualsToken,
  ts.SyntaxKind.SlashEqualsToken,
  ts.SyntaxKind.PercentEqualsToken,
  ts.SyntaxKind.AmpersandEqualsToken,
  ts.SyntaxKind.BarEqualsToken,
  ts.SyntaxKind.CaretEqualsToken,
  ts.SyntaxKind.LessThanLessThanEqualsToken,
  ts.SyntaxKind.GreaterThanGreaterThanEqualsToken,
  ts.SyntaxKind.GreaterThanGreaterThanGreaterThanEqualsToken,
  ts.SyntaxKind.BarBarEqualsToken,
  ts.SyntaxKind.AmpersandAmpersandEqualsToken,
  ts.SyntaxKind.QuestionQuestionEqualsToken,
  ts.SyntaxKind.AsteriskAsteriskEqualsToken,
]);

const EQ_OPS = new Set([
  ts.SyntaxKind.EqualsEqualsToken,
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
]);

/** 通用 UI 类：JS↔CSS 确实耦合，但通常不是"改一处会坏另一处"的语义约束；降权不隐藏 */
const GENERIC_CLASSES = new Set(['on', 'off', 'active', 'selected', 'open', 'show', 'hidden', 'disabled', 'loading', 'visible']);

function isAssign(n: ts.BinaryExpression): boolean {
  return ASSIGN_OPS.has(n.operatorToken.kind);
}

function isIdentifierText(s: string): boolean {
  return /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/.test(s);
}

/** RHS 里的判别式：`next === 'move'` → `next`；`!d` → `d`；其余返回 null（不强凑） */
function discriminantOf(rhs: ts.Expression, sf: ts.SourceFile): string | null {
  if (ts.isBinaryExpression(rhs) && EQ_OPS.has(rhs.operatorToken.kind)) {
    const left = rhs.left.getText(sf).replace(/\s+/g, '');
    if (isIdentifierText(left) && !/^(true|false|null|undefined)$/.test(left)) return left;
  }
  if (ts.isPrefixUnaryExpression(rhs) && rhs.operator === ts.SyntaxKind.ExclamationToken) {
    const t = rhs.operand.getText(sf).replace(/\s+/g, '');
    if (isIdentifierText(t)) return t;
  }
  return null;
}

function within(n: ts.Node, range: ts.Node): boolean {
  return n.getStart() >= range.getStart() && n.getEnd() <= range.getEnd();
}

/** 离这个读点最近的外层 if 条件；"锚点优先"这种仲裁就是靠它被看见的 */
function guardOf(n: ts.Node, sf: ts.SourceFile): string | undefined {
  let cur: ts.Node | undefined = n.parent;
  while (cur && !ts.isFunctionLike(cur) && !ts.isSourceFile(cur)) {
    if (ts.isIfStatement(cur) && within(n, cur.expression)) {
      return cur.expression.getText(sf).replace(/\s+/g, ' ').trim().slice(0, 120);
    }
    cur = cur.parent;
  }
  return undefined;
}

/** 读点判定：声明名、赋值左侧、自增/自减、被调用名、属性名都不算读 */
function isRead(n: ts.Identifier): boolean {
  const p = n.parent;
  if (!p) return true;
  if (ts.isVariableDeclaration(p) && p.name === n) return false;
  if (ts.isBindingElement(p) && p.name === n) return false;
  if (ts.isParameter(p) && p.name === n) return false;
  if (ts.isBinaryExpression(p) && p.left === n && isAssign(p)) return false;
  if (
    (ts.isPrefixUnaryExpression(p) || ts.isPostfixUnaryExpression(p)) &&
    (p.operator === ts.SyntaxKind.PlusPlusToken || p.operator === ts.SyntaxKind.MinusMinusToken) &&
    p.operand === n
  ) {
    return false;
  }
  if (ts.isCallExpression(p) && p.expression === n) return false;
  if (ts.isPropertyAccessExpression(p) && p.name === n) return false;
  if (ts.isPropertyAssignment(p) && p.name === n) return false;
  if (ts.isImportSpecifier(p) || ts.isImportClause(p) || ts.isNamespaceImport(p)) return false;
  return true;
}

function stringLiteralOf(n: ts.Node | undefined): string | null {
  if (!n) return null;
  if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) return n.text;
  return null;
}

/**
 * 扫一个文件：flag 组、flag 读点、classList 写点、CSS 类选择器。
 * 只做"同文件内"的绑定抽取；跨符号/跨文件的 zone 由 buildModelZones 合成。
 */
export function collectModelFacts(input: CollectInput): ModelFacts {
  const { file, sf, symbols, mutable, dataNames } = input;
  const groups: FlagGroup[] = [];
  const reads: FlagRead[] = [];
  const classWrites: ClassWrite[] = [];

  const lineOf = (n: ts.Node): number => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
  const ownerAt = (line: number): string => {
    let best: { name: string; line: number; endLine: number } | undefined;
    for (const s of symbols) {
      if (s.line <= line && line <= (s.endLine || s.line)) {
        if (!best || s.endLine - s.line < best.endLine - best.line) best = s;
      }
    }
    return best?.name ?? '@top';
  };

  /** RHS 里的标识符：判"两处写的是不是同一份值"（`nx`/`ny` 这种） */
  const ID_STOP = new Set([
    'true', 'false', 'null', 'undefined', 'new', 'this',
    'Math', 'Number', 'String', 'Boolean', 'JSON', 'Object', 'Array',
    'translate', 'px', 'template', 'return', 'if', 'else',
    // 常见局部/迭代名：它们出现在两边只说明"用同一个循环变量"，不是同一份值
    'i', 'j', 'k', 'it', 'p', 'el', 'eid', 'n', 'v',
  ]);
  const idsOf = (expr: ts.Expression, exclude: string[]): string[] => {
    const text = expr.getText(sf);
    const ids = [...new Set(text.match(/[A-Za-z_$][\w$]*/g) ?? [])];
    return ids.filter((id) => !ID_STOP.has(id) && !exclude.includes(id));
  };
  /** 赋值左侧的根：`POS[eid]` → POS；`el.style.transform` → {base:el, prop:style.transform} */
  const rootBaseOf = (expr: ts.Expression): { base: string; prop?: string } => {
    if (ts.isIdentifier(expr)) return { base: expr.text };
    if (ts.isElementAccessExpression(expr)) {
      let cur: ts.Expression = expr.expression;
      while (ts.isElementAccessExpression(cur) || ts.isPropertyAccessExpression(cur)) cur = cur.expression;
      return { base: cur.getText(sf).replace(/\s+/g, '').slice(0, 40) };
    }
    if (ts.isPropertyAccessExpression(expr)) {
      const parts: string[] = [];
      let cur: ts.Expression = expr;
      while (ts.isPropertyAccessExpression(cur)) {
        parts.unshift(cur.name.text);
        cur = cur.expression;
      }
      return { base: cur.getText(sf).replace(/\s+/g, '').slice(0, 40), prop: parts.join('.') };
    }
    return { base: expr.getText(sf).replace(/\s+/g, '').slice(0, 40) };
  };

  const groupMap = new Map<string, FlagGroup>();
  const addAssign = (flag: string, line: number, discriminant: string, kind: 'assign' | 'switch'): void => {
    const symbol = ownerAt(line);
    const key = `${symbol}|${discriminant}|${kind}`;
    let g = groupMap.get(key);
    if (!g) {
      g = { file, symbol, discriminant, flags: [], kind };
      groupMap.set(key, g);
    }
    if (!g.flags.some((f) => f.name === flag)) g.flags.push({ name: flag, line });
  };

  const seenAssign = new WeakSet<ts.Node>();
  const visit = (n: ts.Node): void => {
    // switch(d) { case 'move': MOVE_MODE = true; ... } —— 开关式状态机
    if (ts.isSwitchStatement(n) && ts.isIdentifier(n.expression)) {
      const d = n.expression.getText(sf).replace(/\s+/g, '');
      for (const clause of n.caseBlock.clauses) {
        const walkCase = (c: ts.Node): void => {
          if (ts.isFunctionLike(c)) return;
          if (ts.isBinaryExpression(c) && isAssign(c) && ts.isIdentifier(c.left) && mutable.has(c.left.text)) {
            seenAssign.add(c);
            addAssign(c.left.text, lineOf(c), d, 'switch');
          }
          c.forEachChild(walkCase);
        };
        clause.forEachChild(walkCase);
      }
    }
    if (
      ts.isBinaryExpression(n) &&
      isAssign(n) &&
      ts.isIdentifier(n.left) &&
      mutable.has(n.left.text) &&
      !seenAssign.has(n)
    ) {
      const d = discriminantOf(n.right, sf);
      if (d) addAssign(n.left.text, lineOf(n), d, 'assign');
    }
    n.forEachChild(visit);
  };
  visit(sf);
  groups.push(...groupMap.values());

  // M12：置位 → 异步 → finally 清除（同一 flag）。触发名与框架 trigger 同源：suppress/reentr/inflight/busy
  const reentrant: ReentrantFact[] = [];
  const REENT_RE = /(suppress|reentr|inflight|busy)/i;
  const hasAwaitIn = (n: ts.Node): boolean => {
    let hit = false;
    const v = (x: ts.Node): void => {
      if (hit) return;
      if (ts.isAwaitExpression(x)) {
        hit = true;
        return;
      }
      x.forEachChild(v);
    };
    v(n);
    return hit;
  };
  const clearsInFinally = (fn: ts.Node, name: string): boolean => {
    let hit = false;
    const re = new RegExp(String.raw`\b${name}\s*=\s*false`);
    const v = (x: ts.Node): void => {
      if (hit) return;
      if (ts.isTryStatement(x) && x.finallyBlock) {
        if (re.test(x.finallyBlock.getText(sf))) {
          hit = true;
          return;
        }
      }
      x.forEachChild(v);
    };
    v(fn);
    return hit;
  };
  const visitReent = (n: ts.Node): void => {
    // 只要"有函数体"的那几类（签名声明没有体，ts.isFunctionLike 会把它们一起框进来）
    const fnBody: ts.ConciseBody | undefined =
      ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isArrowFunction(n) || ts.isMethodDeclaration(n) || ts.isConstructorDeclaration(n)
        ? (n as ts.FunctionLikeDeclaration).body
        : undefined;
    if (fnBody) {
      const hits: Array<{ flag: string; line: number }> = [];
      const walk = (x: ts.Node): void => {
        if (
          ts.isBinaryExpression(x) &&
          x.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
          ts.isIdentifier(x.left) &&
          x.right.kind === ts.SyntaxKind.TrueKeyword &&
          REENT_RE.test(x.left.text)
        ) {
          hits.push({ flag: x.left.text, line: lineOf(x) });
        }
        x.forEachChild(walk);
      };
      walk(fnBody);
      for (const h of hits) {
        reentrant.push({
          file,
          symbol: ownerAt(h.line),
          line: h.line,
          flag: h.flag,
          hasAwait: hasAwaitIn(fnBody),
          clearedInFinally: clearsInFinally(fnBody, h.flag),
        });
      }
    }
    n.forEachChild(visitReent);
  };
  visitReent(sf);

  const seenRead = new Set<string>();
  const visitRead = (n: ts.Node): void => {
    if (ts.isIdentifier(n) && mutable.has(n.text) && isRead(n)) {
      const line = lineOf(n);
      const symbol = ownerAt(line);
      const key = `${symbol}|${n.text}|${line}`;
      if (!seenRead.has(key)) {
        seenRead.add(key);
        reads.push({ file, symbol, line, flag: n.text, guard: guardOf(n, sf) });
      }
    }
    n.forEachChild(visitRead);
  };
  visitRead(sf);

  const visitClass = (n: ts.Node): void => {
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
      const m = n.expression;
      if (
        ['add', 'remove', 'toggle'].includes(m.name.text) &&
        ts.isPropertyAccessExpression(m.expression) &&
        m.expression.name.text === 'classList'
      ) {
        const line = lineOf(n);
        const symbol = ownerAt(line);
        for (const a of n.arguments) {
          const className = stringLiteralOf(a);
          if (className) classWrites.push({ file, line, symbol, className });
        }
      }
    }
    n.forEachChild(visitClass);
  };
  visitClass(sf);

  // ---- M03 DOM 所有权/搬移：源层查询 + 目标层清空 + appendChild + 源层空早退 ----
  const domQueries: DomQuery[] = [];
  const domAppends: DomAppend[] = [];
  const domClears: DomClear[] = [];
  const domEarly: DomEarly[] = [];
  const keySymbols = new Set<string>();
  const varNameOf = (n: ts.Node): string | undefined => {
    let cur: ts.Node | undefined = n;
    while (cur && !ts.isFunctionLike(cur) && !ts.isSourceFile(cur)) {
      if (ts.isVariableDeclaration(cur) && ts.isIdentifier(cur.name)) return cur.name.text;
      cur = cur.parent;
    }
    return undefined;
  };
  const visitDom = (n: ts.Node): void => {
    const line = lineOf(n);
    const symbol = ownerAt(line);
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
      const name = n.expression.name.text;
      const recv = n.expression.expression.getText(sf).replace(/\s+/g, '');
      if (name === 'querySelectorAll') {
        const selector = stringLiteralOf(n.arguments[0]);
        if (selector) domQueries.push({ file, symbol, line, sourceExpr: recv, selector, varName: varNameOf(n) });
      } else if (name === 'appendChild') {
        domAppends.push({ file, symbol, line, targetExpr: recv });
      }
    }
    if (ts.isBinaryExpression(n) && isAssign(n) && ts.isPropertyAccessExpression(n.left)) {
      const prop = n.left.name.text;
      if ((prop === 'innerHTML' || prop === 'textContent') && stringLiteralOf(n.right) === '') {
        domClears.push({
          file,
          symbol,
          line,
          targetExpr: n.left.expression.getText(sf).replace(/\s+/g, ''),
          prop,
        });
      }
    }
    if (ts.isIfStatement(n) && /\.length/.test(n.expression.getText(sf))) {
      const thenText = n.thenStatement.getText(sf);
      if (/\breturn\b/.test(thenText)) {
        const m = /([A-Za-z_$][\w$]*)\.length/.exec(n.expression.getText(sf));
        domEarly.push({
          file,
          symbol,
          line,
          cond: n.expression.getText(sf).replace(/\s+/g, ' ').slice(0, 80),
          varName: m?.[1],
        });
      }
    }
    if (
      (ts.isPropertyAccessExpression(n) && n.name.text === 'dataset') ||
      (ts.isStringLiteral(n) && /^data-/.test(n.text))
    ) {
      keySymbols.add(`${file}#${symbol}`);
    }
    n.forEachChild(visitDom);
  };
  visitDom(sf);

  // ---- M10 双写/镜像：同一 RHS 写进 state 与 dom；state 被 setItem 持久化 ----
  const dualWrites: DualWrite[] = [];
  const storageWrites: StorageWrite[] = [];
  /**
   * 调用方索引：这里**特意不用 `symbols[].calls`**——`scanScope` 把事件回调里的调用
   * 当成"触发时才发生"而不计入 calls（设计如此）。但 M10b 要的恰恰是
   * "bindDrag 里的 pointerup 回调会调 savePos"这种跨回调关系，所以单独走一遍 AST。
   */
  const callOwners = new Map<string, Set<string>>();
  const visitCalls = (n: ts.Node): void => {
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression)) {
      const callee = n.expression.text;
      const line = lineOf(n);
      const owner = ownerAt(line);
      const set = callOwners.get(callee) ?? new Set<string>();
      set.add(owner);
      callOwners.set(callee, set);
    }
    n.forEachChild(visitCalls);
  };
  visitCalls(sf);
  const visitDual = (n: ts.Node): void => {
    if (ts.isBinaryExpression(n) && isAssign(n)) {
      const line = lineOf(n);
      const symbol = ownerAt(line);
      const b = rootBaseOf(n.left);
      if (dataNames.has(b.base)) {
        dualWrites.push({ file, symbol, line, kind: 'state', target: b.base, rhsIds: idsOf(n.right, [b.base]) });
      } else if (b.prop && /(^|\.)style\.|(^|\.)(textContent|innerHTML|value|hidden)$/.test(b.prop)) {
        dualWrites.push({
          file,
          symbol,
          line,
          kind: 'dom',
          target: `${b.base}.${b.prop}`,
          rhsIds: idsOf(n.right, [b.base]),
        });
      }
    }
    if (
      ts.isCallExpression(n) &&
      ts.isPropertyAccessExpression(n.expression) &&
      n.expression.name.text === 'setItem' &&
      ts.isIdentifier(n.expression.expression) &&
      n.expression.expression.text === 'localStorage'
    ) {
      const line = lineOf(n);
      const symbol = ownerAt(line);
      const keyText = n.arguments[0]?.getText(sf).replace(/\s+/g, ' ').slice(0, 60) ?? '?';
      const symReads = symbols.find((s) => s.name === symbol)?.reads ?? [];
      const callers = [...(callOwners.get(symbol) ?? [])];
      storageWrites.push({
        file,
        symbol,
        line,
        keyText,
        stateReads: symReads.filter((r) => dataNames.has(r)),
        callers,
      });
    }
    n.forEachChild(visitDual);
  };
  visitDual(sf);

  // ---- M02 仲裁/优先级：同事件上的多个注册 + 第一道 guard + 是否 stopPropagation ----
  const eventHandlers: EventHandler[] = [];
  const firstReturnGuard = (cb: ts.ArrowFunction | ts.FunctionExpression): string | undefined => {
    let found: string | undefined;
    const walk = (n: ts.Node): void => {
      if (found) return;
      // 只认回调自己的第一层 guard；嵌套函数里的 guard 属于另一个执行单元
      if (ts.isFunctionLike(n) && n !== cb) return;
      if (ts.isIfStatement(n) && /\breturn\b/.test(n.thenStatement.getText(sf))) {
        found = n.expression.getText(sf).replace(/\s+/g, ' ').slice(0, 100);
        return;
      }
      n.forEachChild(walk);
    };
    cb.forEachChild(walk);
    return found;
  };
  const visitEvents = (n: ts.Node): void => {
    if (
      ts.isCallExpression(n) &&
      ts.isPropertyAccessExpression(n.expression) &&
      n.expression.name.text === 'addEventListener'
    ) {
      const event = stringLiteralOf(n.arguments[0]);
      const cb = n.arguments[1];
      if (event && cb && (ts.isArrowFunction(cb) || ts.isFunctionExpression(cb))) {
        const line = lineOf(n);
        const symbol = ownerAt(line);
        const target = n.expression.expression.getText(sf).replace(/\s+/g, ' ').slice(0, 60);
        const guard = firstReturnGuard(cb);
        const stops = /stopPropagation|stopImmediatePropagation/.test(cb.getText(sf));
        eventHandlers.push({ file, symbol, line, event, target, ...(guard ? { guard } : {}), stops });
      }
    }
    n.forEachChild(visitEvents);
  };
  visitEvents(sf);

  // ---- M04 守卫-使用：`if (!x) return` 之后同符号还在用 x ----
  // 先收"来自调用/查询的变量"：只有这类值（querySelectorAll / Map.get / closest）的
  // 空值/空集合检查才值得报；普通入参的 if (!xs.length) return 到处都是，不报。
  const varMeta = new Map<string, { dom: boolean }>();
  const visitDecls = (n: ts.Node): void => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) {
      let hasCall = false;
      const walkInit = (z: ts.Node): void => {
        if (ts.isCallExpression(z) || ts.isNewExpression(z)) hasCall = true;
        z.forEachChild(walkInit);
      };
      walkInit(n.initializer);
      if (hasCall) {
        const line = lineOf(n);
        const initText = n.initializer.getText(sf);
        varMeta.set(`${ownerAt(line)}|${n.name.text}`, {
          dom: /querySelector|closest|getElementById/.test(initText),
        });
      }
    }
    n.forEachChild(visitDecls);
  };
  visitDecls(sf);

  const guardVarOf = (cond: string): string | null => {
    const c = cond.replace(/\s+/g, ' ');
    let m = /!\s*([A-Za-z_$][\w$]*)\.(?:length|size)\b/.exec(c);
    if (m) return m[1]!;
    m = /([A-Za-z_$][\w$]*)\.(?:length|size)\s*(?:===?|!==?)\s*0\b/.exec(c);
    if (m) return m[1]!;
    m = /([A-Za-z_$][\w$]*)\s*(?:===?|!==?)\s*(?:null|undefined)\b/.exec(c);
    if (m) return m[1]!;
    m = /!\s*([A-Za-z_$][\w$]*)\b/.exec(c);
    const cand = m?.[1];
    if (cand && !['this', 'e', 'ev', 'i', 'j', 'k', 'n', 'true', 'false', 'Array', 'Object'].includes(cand)) return cand;
    return null;
  };
  const guards: GuardFact[] = [];
  const guardNames = new Set<string>();
  const endLineOf = (n: ts.Node): number => sf.getLineAndCharacterOfPosition(n.getEnd()).line + 1;
  const visitGuards = (n: ts.Node): void => {
    if (ts.isIfStatement(n) && /\b(return|throw)\b/.test(n.thenStatement.getText(sf))) {
      const cond = n.expression.getText(sf).replace(/\s+/g, ' ').slice(0, 100);
      const x = guardVarOf(cond);
      if (x) {
        const line = lineOf(n);
        const symbol = ownerAt(line);
        const meta = varMeta.get(`${symbol}|${x}`);
        guards.push({
          file,
          symbol,
          line,
          endLine: endLineOf(n),
          x,
          cond,
          derived: !!meta,
          collection: /\.(length|size)\b/.test(cond),
          dom: !!meta?.dom,
        });
        guardNames.add(x);
      }
    }
    n.forEachChild(visitGuards);
  };
  visitGuards(sf);

  const identReads: IdentRead[] = [];
  if (guardNames.size) {
    const seenRead = new Set<string>();
    const visitGuardReads = (n: ts.Node): void => {
      if (ts.isIdentifier(n) && guardNames.has(n.text) && isRead(n)) {
        const line = lineOf(n);
        const symbol = ownerAt(line);
        const key = `${symbol}|${n.text}|${line}`;
        if (!seenRead.has(key)) {
          seenRead.add(key);
          identReads.push({ file, symbol, line, name: n.text });
        }
      }
      n.forEachChild(visitGuardReads);
    };
    visitGuardReads(sf);
  }

  // ---- M05 排序-消费：sort 之后的 slice(0,/ [0] / at(0) / find / shift ----
  const sorts: SortFact[] = [];
  const consumes: ConsumeFact[] = [];
  const isZero = (e: ts.Expression | undefined): boolean => !!e && ts.isNumericLiteral(e) && e.text === '0';
  const sortVarName = (n: ts.Node): string | undefined => {
    let cur: ts.Node | undefined = n;
    while (cur && !ts.isFunctionLike(cur) && !ts.isSourceFile(cur)) {
      if (ts.isVariableDeclaration(cur) && ts.isIdentifier(cur.name)) return cur.name.text;
      cur = cur.parent;
    }
    return undefined;
  };
  const visitSort = (n: ts.Node): void => {
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
      const name = n.expression.name.text;
      const recvNode = n.expression.expression;
      const receiver = recvNode.getText(sf).replace(/\s+/g, ' ').slice(0, 90);
      // 行号取 `.sort` / `.slice` 的方法名所在行；CallExpression.getStart 会落到整条链的起点
      const line = sf.getLineAndCharacterOfPosition(n.expression.name.getStart(sf)).line + 1;
      const symbol = ownerAt(line);
      const pos = n.getStart(sf);
      const end = n.getEnd();
      const receiverStart = recvNode.getStart(sf);
      const receiverEnd = recvNode.getEnd();
      if (name === 'sort') {
        const varName = sortVarName(n);
        sorts.push({ file, symbol, line, target: receiver, ...(varName ? { varName } : {}), pos, end });
      } else if (name === 'slice' && isZero(n.arguments[0])) {
        consumes.push({ file, symbol, line, receiver, kind: 'slice0', receiverStart, receiverEnd });
      } else if (name === 'at' && isZero(n.arguments[0])) {
        consumes.push({ file, symbol, line, receiver, kind: 'at0', receiverStart, receiverEnd });
      } else if (name === 'find') {
        consumes.push({ file, symbol, line, receiver, kind: 'find', receiverStart, receiverEnd });
      } else if (name === 'shift') {
        consumes.push({ file, symbol, line, receiver, kind: 'shift', receiverStart, receiverEnd });
      }
    }
    if (ts.isElementAccessExpression(n) && isZero(n.argumentExpression)) {
      const line = lineOf(n);
      const recvNode = n.expression;
      consumes.push({
        file,
        symbol: ownerAt(line),
        line,
        receiver: recvNode.getText(sf).replace(/\s+/g, ' ').slice(0, 90),
        kind: 'first',
        receiverStart: recvNode.getStart(sf),
        receiverEnd: recvNode.getEnd(),
      });
    }
    n.forEachChild(visitSort);
  };
  visitSort(sf);

  // ---- M08 缓存-失效：cache.get 之后的 guard 字段 vs cache.set 存的字段 ----
  const statLineBySymbol = new Map<string, number>();
  const visitStats = (n: ts.Node): void => {
    if (
      ts.isCallExpression(n) &&
      ts.isIdentifier(n.expression) &&
      ['statSync', 'stat', 'lstatSync'].includes(n.expression.text)
    ) {
      const line = lineOf(n);
      const symbol = ownerAt(line);
      if (!statLineBySymbol.has(symbol)) statLineBySymbol.set(symbol, line);
    }
    n.forEachChild(visitStats);
  };
  visitStats(sf);

  const cacheHits: CacheHit[] = [];
  const cacheStores: CacheStore[] = [];
  const cacheGets: Array<{ hit: CacheHit; pos: number }> = [];
  const visitCache = (n: ts.Node): void => {
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
      const name = n.expression.name.text;
      const recv = n.expression.expression.getText(sf).replace(/\s+/g, '');
      if ((name === 'get' || name === 'set') && dataNames.has(recv)) {
        const line = lineOf(n);
        const symbol = ownerAt(line);
        if (name === 'get') {
          const hitVar = sortVarName(n);
          const statLine = statLineBySymbol.get(symbol);
          cacheGets.push({
            hit: {
              file,
              symbol,
              line,
              cache: recv,
              fields: [],
              ...(hitVar ? { hitVar } : {}),
              ...(statLine ? { statLine } : {}),
            },
            pos: n.getStart(sf),
          });
        } else {
          const obj = n.arguments[1];
          if (obj && ts.isObjectLiteralExpression(obj)) {
            const fields = obj.properties
              .map((p) =>
                ts.isPropertyAssignment(p) && ts.isIdentifier(p.name)
                  ? p.name.text
                  : ts.isShorthandPropertyAssignment(p)
                    ? p.name.text
                    : '',
              )
              .filter(Boolean);
            cacheStores.push({ file, symbol, line, cache: recv, fields });
          }
        }
      }
    }
    n.forEachChild(visitCache);
  };
  visitCache(sf);

  const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const fieldsOf = (cond: string, hitVar: string): string[] => {
    const re = new RegExp(`\\b${escapeRe(hitVar)}\\??\\.(\\w+)\\s*(?:===|==|!==|!=)`, 'g');
    const out = new Set<string>();
    let m: RegExpExecArray | null;
    while ((m = re.exec(cond))) out.add(m[1]!);
    return [...out];
  };
  for (const { hit, pos } of cacheGets) {
    if (!hit.hitVar) {
      cacheHits.push(hit);
      continue;
    }
    let best: { line: number; cond: string; start: number } | undefined;
    const visitIf = (n: ts.Node): void => {
      if (ts.isIfStatement(n) && n.getStart(sf) > pos) {
        const line = lineOf(n);
        if (ownerAt(line) === hit.symbol) {
          const cond = n.expression.getText(sf).replace(/\s+/g, ' ').slice(0, 140);
          if (cond.includes(hit.hitVar!)) {
            if (!best || n.getStart(sf) < best.start) best = { line, cond, start: n.getStart(sf) };
          }
        }
      }
      n.forEachChild(visitIf);
    };
    visitIf(sf);
    if (best) {
      hit.guardLine = best.line;
      hit.cond = best.cond;
      hit.fields = fieldsOf(best.cond, hit.hitVar);
    }
    cacheHits.push(hit);
  }

  // ---- M15 字符串键协议：localStorage/sessionStorage 的 get/set/remove 键表达式 ----
  const keyUses: KeyUse[] = [];
  const keyExprOf = (a: ts.Expression | undefined): { text: string; name?: string } | null => {
    if (!a) return null;
    if (ts.isCallExpression(a) && ts.isIdentifier(a.expression)) {
      return { text: a.getText(sf).replace(/\s+/g, ''), name: a.expression.text };
    }
    return { text: a.getText(sf).replace(/\s+/g, ' ').slice(0, 90) };
  };
  const visitKeys = (n: ts.Node): void => {
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
      const method = n.expression.name.text;
      const recv = n.expression.expression;
      if (
        (method === 'getItem' || method === 'setItem' || method === 'removeItem') &&
        ts.isIdentifier(recv) &&
        (recv.text === 'localStorage' || recv.text === 'sessionStorage')
      ) {
        const key = keyExprOf(n.arguments[0]);
        if (key) {
          const line = lineOf(n);
          const symbol = ownerAt(line);
          keyUses.push({
            file,
            symbol,
            line,
            kind: method === 'getItem' ? 'read' : method === 'setItem' ? 'write' : 'remove',
            keyText: key.text,
            ...(key.name ? { keyName: key.name } : {}),
          });
        }
      }
    }
    n.forEachChild(visitKeys);
  };
  visitKeys(sf);
  const keyBuilders: KeyBuilder[] = symbols
    .filter((s) => /Key$/.test(s.name))
    .map((s) => ({ file, name: s.name, line: s.line }));

  // ---- M11 disposer 生命周期：ctx.on(...) 的返回值必须被收集，并在卸载时调用 ----
  const disposers: DisposerFact[] = [];
  const visitDisposers = (n: ts.Node): void => {
    if (
      ts.isCallExpression(n) &&
      ts.isPropertyAccessExpression(n.expression) &&
      n.expression.name.text === 'on'
    ) {
      const recv = n.expression.expression.getText(sf).replace(/\s+/g, '');
      const event = stringLiteralOf(n.arguments[0]);
      if ((recv === 'ctx' || recv.endsWith('.ctx')) && event) {
        const line = lineOf(n);
        const symbol = ownerAt(line);
        const callee = `${recv}.on`;
        const p = n.parent;
        let collected: DisposerFact['collected'] = 'bare';
        let holder: string | undefined;
        if (
          p &&
          ts.isCallExpression(p) &&
          ts.isPropertyAccessExpression(p.expression) &&
          p.expression.name.text === 'push' &&
          p.arguments.includes(n)
        ) {
          collected = 'push';
          holder = p.expression.expression.getText(sf).replace(/\s+/g, '').slice(0, 40);
        } else if (p && ts.isVariableDeclaration(p) && p.initializer === n && ts.isIdentifier(p.name)) {
          collected = 'assign';
          holder = p.name.text;
        } else if (
          p &&
          ts.isBinaryExpression(p) &&
          p.right === n &&
          isAssign(p) &&
          ts.isIdentifier(p.left)
        ) {
          collected = 'assign';
          holder = p.left.text;
        } else if (p && ts.isReturnStatement(p)) {
          collected = 'return';
        }

        let cleanupLine: number | undefined;
        let cleanupSymbol: string | undefined;
        if (holder) {
          const wantCall = collected === 'assign';
          const visitCleanup = (m: ts.Node): void => {
            if (cleanupLine) return;
            if (ts.isReturnStatement(m) && m.expression && ts.isIdentifier(m.expression) && m.expression.text === holder) {
              const l = lineOf(m);
              if (l > line) {
                cleanupLine = l;
                cleanupSymbol = ownerAt(l);
              }
            }
            if (
              wantCall &&
              ts.isCallExpression(m) &&
              ts.isIdentifier(m.expression) &&
              m.expression.text === holder
            ) {
              const l = lineOf(m);
              if (l > line) {
                cleanupLine = l;
                cleanupSymbol = ownerAt(l);
              }
            }
            m.forEachChild(visitCleanup);
          };
          visitCleanup(sf);
        }

        disposers.push({
          file,
          symbol,
          line,
          callee,
          event,
          collected,
          ...(holder ? { holder } : {}),
          ...(cleanupLine ? { cleanupLine } : {}),
          ...(cleanupSymbol ? { cleanupSymbol } : {}),
        });
      }
    }
    n.forEachChild(visitDisposers);
  };
  visitDisposers(sf);

  return {
    groups,
    reads,
    classWrites,
    cssClasses: input.html ? cssClassesOfHtml(input.html, file) : [],
    domQueries,
    domAppends,
    domClears,
    domEarly,
    keySymbols: [...keySymbols],
    dualWrites,
    storageWrites,
    eventHandlers,
    guards,
    reentrant,
    identReads,
    sorts,
    consumes,
    cacheHits,
    cacheStores,
    keyUses,
    keyBuilders,
    disposers,
  };
}

/** HTML 里的类选择器（只取 `.x`；行号与源文件对齐） */
export function cssClassesOfHtml(html: string, file: string): CssClass[] {
  const out: CssClass[] = [];
  const lines = html.split('\n');
  let inStyle = false;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i] ?? '';
    if (!inStyle) {
      if (!/<style\b/i.test(raw)) continue;
      inStyle = true;
    }
    if (/<\/style>/i.test(raw)) inStyle = false;
    // 去 HTML 标签与 CSS 注释后只看这一行；选择器可以跨行，v0 只认单行（宁可漏，不可错）
    const text = raw.replace(/<[^>]*>/g, ' ').replace(/\/\*.*?\*\//g, ' ');
    const re = /\.([A-Za-z_][\w-]*)/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text))) {
      const className = m[1];
      if (className) out.push({ file, line: i + 1, className, raw: text.trim() });
    }
  }
  return out;
}

export interface BuildInput {
  groups: FlagGroup[];
  reads: FlagRead[];
  classWrites: ClassWrite[];
  cssClasses: CssClass[];
  domQueries: DomQuery[];
  domAppends: DomAppend[];
  domClears: DomClear[];
  domEarly: DomEarly[];
  keySymbols: string[];
  dualWrites: DualWrite[];
  storageWrites: StorageWrite[];
  eventHandlers: EventHandler[];
  guards: GuardFact[];
  identReads: IdentRead[];
  sorts: SortFact[];
  consumes: ConsumeFact[];
  cacheHits: CacheHit[];
  cacheStores: CacheStore[];
  keyUses: KeyUse[];
  keyBuilders: KeyBuilder[];
  disposers: DisposerFact[];
  maxSites?: number;
}

/**
 * 合成 zone：
 *   M01 —— 同一写者的成组 flag + 全项目读者（按符号聚合，一个读者只占一行）；没有读者不建。
 *   M16 —— 同一类名既有 JS 写点又有 CSS 读点；只有一边不建。
 */
export function buildModelZones(input: BuildInput): ModelZone[] {
  const zones: ModelZone[] = [];
  const maxSites = input.maxSites ?? 12;

  // ---- M01 状态机/互斥 ----
  for (const g of input.groups) {
    const flags = [...new Set(g.flags.map((f) => f.name))];
    if (flags.length < 2) continue;
    const flagSet = new Set(flags);
    const bySymbol = new Map<
      string,
      { file: string; symbol: string; line: number; guard?: string; readFlags: Set<string> }
    >();
    for (const r of input.reads) {
      if (!flagSet.has(r.flag)) continue;
      // 写者自己的读（if (MOVE_MODE) savePos()）属于写者内部状态，不重复列成读者
      if (r.file === g.file && r.symbol === g.symbol) continue;
      const key = `${r.file}#${r.symbol}`;
      let s = bySymbol.get(key);
      if (!s) {
        s = { file: r.file, symbol: r.symbol, line: r.line, readFlags: new Set() };
        bySymbol.set(key, s);
      }
      if (r.guard) {
        // 一个读者只留第一条守卫（"锚点优先"就在这一条里）；其余读法折成 flags
        if (!s.guard) {
          s.guard = r.guard;
          s.line = Math.min(s.line, r.line);
        }
      } else {
        s.readFlags.add(r.flag);
      }
    }
    if (!bySymbol.size) continue;
    const readerSites: ZoneSite[] = [...bySymbol.values()]
      .sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line)
      .map((s) => ({
        file: s.file,
        line: s.line,
        symbol: s.symbol,
        role: 'reader' as const,
        note: s.guard ? `守卫 ${s.guard}` : `读 ${[...s.readFlags].join('/')}`,
      }));
    const sites: ZoneSite[] = [
      { file: g.file, line: g.flags[0]!.line, symbol: g.symbol, role: 'writer', note: `写 ${flags.join('/')}` },
      ...readerSites,
    ];
    const crossFile = [...bySymbol.values()].some((s) => s.file !== g.file);
    const hasGuard = [...bySymbol.values()].some((s) => !!s.guard);
    zones.push({
      model: 'M01',
      label: MODEL_META.M01.label,
      value: flags,
      invariant: 'exactly-one',
      statement: `${flags.join(' / ')} 互斥：同时只能有一个为真（写者 ${g.symbol}）；新增/删除状态必须同步所有读者与 CSS`,
      writer: `${g.file}#${g.symbol}`,
      sites: sites.slice(0, maxSites),
      score: 2 + Math.min(bySymbol.size, 8) + (crossFile ? 1 : 0) + (hasGuard ? 1 : 0),
      confidence: 'inferred',
    });
  }

  // ---- M02 仲裁/优先级 ----
  // 形态：同一事件上 ≥2 个注册；其中一个 stopPropagation（先接管），另一个的 guard 让位于同一个模式 flag。
  // 只有"同事件 + 同一 flag"才配对——不把"任意两个 handler"当成优先级。
  const flagTokens = (guard?: string): string[] => {
    if (!guard) return [];
    const out = new Set<string>();
    for (const m of guard.match(/\b[A-Z][A-Z0-9_]{2,}\b/g) ?? []) {
      if (['TRUE', 'FALSE', 'NULL', 'UNDEFINED'].includes(m)) continue;
      out.add(m);
    }
    return [...out];
  };
  const byEvent = new Map<string, EventHandler[]>();
  for (const h of input.eventHandlers) {
    const arr = byEvent.get(h.event) ?? [];
    arr.push(h);
    byEvent.set(h.event, arr);
  }
  const seenArb = new Set<string>();
  for (const [event, hs] of byEvent) {
    if (hs.length < 2) continue;
    for (const winner of hs.filter((h) => h.stops)) {
      for (const defer of hs) {
        if (defer === winner || defer.line === winner.line) continue;
        if (defer.symbol === '@top' && winner.symbol === '@top') continue;
        const common = flagTokens(defer.guard).filter((f) => flagTokens(winner.guard).includes(f));
        if (!common.length) continue;
        const flag = common[0]!;
        const key = `${event}|${winner.file}|${winner.line}|${defer.file}|${defer.line}`;
        if (seenArb.has(key)) continue;
        seenArb.add(key);
        const token = flag.split('_').pop()!.toLowerCase();
        // 同一行可能同时有 .anchor-mode 与 .anchor-dot 两个类：只保留一行，避免 CSS 51 · 51
        const css: CssClass[] = [];
        for (const c of input.cssClasses) {
          if (!/pointer-events/.test(c.raw ?? '')) continue;
          if (!c.className.toLowerCase().includes(token)) continue;
          if (css.some((x) => x.file === c.file && x.line === c.line)) continue;
          css.push(c);
          if (css.length >= 2) break;
        }
        const wLabel = winner.symbol === '@top' ? winner.target : winner.symbol;
        const dLabel = defer.symbol === '@top' ? defer.target : defer.symbol;
        const sites: ZoneSite[] = [
          {
            file: defer.file,
            line: defer.line,
            symbol: defer.symbol,
            role: 'writer',
            note: `让位 ${defer.target}:${event}（${defer.guard ?? '无 guard'}）`,
          },
          {
            file: winner.file,
            line: winner.line,
            symbol: winner.symbol,
            role: 'step',
            note: `先接管 ${winner.target}:${event}（${winner.guard ?? '无 guard'}${winner.stops ? '；stopPropagation' : ''}）`,
          },
          ...css.map((c) => ({
            file: c.file,
            line: c.line,
            symbol: '',
            role: 'css' as const,
            note: `pointer-events .${c.className}`,
          })),
        ];
        zones.push({
          model: 'M02',
          label: MODEL_META.M02.label,
          value: [event, flag],
          invariant: 'priority',
          statement:
            `同一 ${event} 上：${wLabel} 先接管（${winner.guard ?? '无 guard'}${winner.stops ? '；stopPropagation' : ''}），` +
            `${dLabel} 让位（${defer.guard ?? '无 guard'}）；改 guard/层序/pointer-events 必须重排优先级`,
          writer: `${defer.file}#${defer.symbol}`,
          sites: sites.slice(0, maxSites),
          score: 6 + (css.length ? 2 : 0),
          confidence: 'inferred',
        });
      }
    }
  }

  // ---- M04 守卫-使用 ----
  // 形态：`if (!x) return/throw` 之后，同一符号里还有 x 的读点。guard 保护的是"后面这些 use"。
  for (const g of input.guards) {
    if (g.symbol === '@top' || !g.derived) continue;
    // 只报"集合空"或"DOM 查询空"的 guard；`if (!r) return` 这类通用结果判空太常见
    if (!g.collection && !g.dom) continue;
    const uses: IdentRead[] = [];
    const seenLines = new Set<number>();
    for (const r of input.identReads) {
      if (r.file !== g.file || r.symbol !== g.symbol || r.name !== g.x) continue;
      if (r.line <= g.endLine || seenLines.has(r.line)) continue;
      seenLines.add(r.line);
      uses.push(r);
      if (uses.length >= 3) break;
    }
    if (!uses.length) continue;
    const sites: ZoneSite[] = [
      { file: g.file, line: g.line, symbol: g.symbol, role: 'writer', note: `guard ${g.cond}` },
      ...uses.map((u) => ({ file: u.file, line: u.line, symbol: u.symbol, role: 'step' as const, note: `用 ${g.x}` })),
    ];
    zones.push({
      model: 'M04',
      label: MODEL_META.M04.label,
      value: [g.x],
      invariant: 'precondition',
      statement:
        `前置条件：${g.x} 经「${g.cond}」后才进入后续使用；` +
        `删掉/移动 guard 或让 ${g.x} 可能为空，后面的 use 会读到空值/undefined`,
      writer: `${g.file}#${g.symbol}`,
      sites: sites.slice(0, maxSites),
      score: 4 + uses.length,
      confidence: 'inferred',
    });
  }

  // ---- M05 排序-消费 ----
  // 形态：sort 之后同一符号里出现 slice(0, / [0] / at(0) / find / shift。顺序成了取值语义的一部分。
  const consumeLabel = (k: ConsumeFact['kind']): string =>
    k === 'slice0' ? 'slice(0,' : k === 'first' ? '[0]' : k === 'at0' ? 'at(0)' : k === 'find' ? 'find(' : 'shift()';
  for (const s of input.sorts) {
    // 展示/渲染符号里的排序是呈现顺序，不是数据顺序（用户原话：只为展示的 sort 不算约束）
    if (/^(render|draw|toast|display|print|format)/i.test(s.symbol)) continue;
    const cs = input.consumes.filter(
      (c) =>
        c.file === s.file &&
        c.symbol === s.symbol &&
        c.line >= s.line &&
        // 直接链式：sort 调用落在消费点的接收者表达式里（flows.sort(...).slice）
        ((c.receiverStart <= s.pos && s.end <= c.receiverEnd) ||
          // 赋值后使用：const sorted = arr.sort(); sorted.slice(...)
          (s.varName ? c.receiver === s.varName : false) ||
          // 同一接收者的后续语句：arr.sort(); arr[0]
          c.receiver === s.target),
    );
    if (!cs.length) continue;
    const picked: ConsumeFact[] = [];
    const seenLines = new Set<number>();
    for (const c of cs) {
      if (seenLines.has(c.line)) continue;
      seenLines.add(c.line);
      picked.push(c);
      if (picked.length >= 3) break;
    }
    const target = s.varName ?? s.target;
    const sites: ZoneSite[] = [
      { file: s.file, line: s.line, symbol: s.symbol, role: 'writer', note: `sort ${s.target}` },
      ...picked.map((c) => ({
        file: c.file,
        line: c.line,
        symbol: c.symbol,
        role: 'step' as const,
        note: `${consumeLabel(c.kind)} ${s.varName ?? s.target}`,
      })),
    ];
    zones.push({
      model: 'M05',
      label: MODEL_META.M05.label,
      value: [target],
      invariant: 'order',
      statement:
        `排序-消费：${target} 先 sort 再 ${picked.map((c) => consumeLabel(c.kind)).join(' / ')}；` +
        `顺序是入选/取值语义的一部分，去掉/移动 sort 会改变结果`,
      writer: `${s.file}#${s.symbol}`,
      sites: sites.slice(0, maxSites),
      score: 5 + picked.length,
      confidence: 'inferred',
    });
  }

  // ---- M08 缓存-失效 ----
  // 形态：cache.set(k, { mtime, size, lines }) + cache.get(k) + hit.mtime/size 的 guard。
  // guard 少一个字段＝可能返回旧缓存；字段以写点为准（扣除 payload），不靠固定字段名。
  const CACHE_PAYLOAD = new Set([
    'lines', 'value', 'data', 'items', 'body', 'content', 'result', 'rows', 'entries', 'payload', 'record', 'list',
  ]);
  for (const h of input.cacheHits) {
    const store = input.cacheStores.find(
      (s) => s.file === h.file && s.symbol === h.symbol && s.cache === h.cache,
    );
    if (!store) continue;
    const stored = store.fields.filter((f) => !CACHE_PAYLOAD.has(f));
    if (!stored.length) continue;
    const missing = stored.filter((f) => !h.fields.includes(f));
    const steps: ZoneSite[] = [
      ...(h.guardLine
        ? [{ file: h.file, line: h.guardLine, symbol: h.symbol, role: 'step' as const, note: `guard ${h.cond}` }]
        : []),
      { file: h.file, line: h.line, symbol: h.symbol, role: 'step' as const, note: `读缓存 ${h.cache}.get` },
      ...(h.statLine
        ? [{ file: h.file, line: h.statLine, symbol: h.symbol, role: 'step' as const, note: 'stat' }]
        : []),
    ].sort((a, b) => a.line - b.line);
    const sites: ZoneSite[] = [
      {
        file: store.file,
        line: store.line,
        symbol: store.symbol,
        role: 'writer',
        note: `写缓存 ${h.cache}（${store.fields.join('/')}）`,
      },
      ...steps,
    ];
    zones.push({
      model: 'M08',
      label: MODEL_META.M08.label,
      value: [h.cache],
      invariant: 'cache-consistency',
      statement:
        `缓存-失效：${h.cache} 读前必须用 ${h.fields.length ? h.fields.join('+') : '（无）'} 判断；` +
        `写点存 ${stored.join('/')}` +
        (missing.length ? `；⚠ guard 缺 ${missing.join('/')}` : '；失效判断已覆盖') +
        `；少一个字段就会返回旧内容`,
      writer: `${store.file}#${store.symbol}`,
      sites: sites.slice(0, maxSites),
      score: 6 + h.fields.length + (missing.length ? 2 : 0),
      confidence: 'inferred',
    });
  }

  // ---- M15 字符串键协议 ----
  // 形态：localStorage.getItem(posKey()) 与 setItem(posKey()) 用同一个键表达式；
  // 或者 `xxxKey()` 只有读/写一侧（改名/拼错的静默断链信号）。
  const keyGroups = new Map<string, KeyUse[]>();
  for (const u of input.keyUses) {
    const k = `${u.file}|${u.keyText}`;
    const arr = keyGroups.get(k) ?? [];
    arr.push(u);
    keyGroups.set(k, arr);
  }
  for (const uses of keyGroups.values()) {
    const reads = uses.filter((u) => u.kind === 'read');
    const writes = uses.filter((u) => u.kind !== 'read');
    const keyText = uses[0]!.keyText;
    const keyName = uses.find((u) => u.keyName)?.keyName;
    const builder = keyName
      ? input.keyBuilders.find((b) => b.file === uses[0]!.file && b.name === keyName)
      : undefined;
    const both = reads.length > 0 && writes.length > 0;
    const oneSidedNamed = !both && !!keyName && /Key$/.test(keyName);
    if (!both && !oneSidedNamed) continue;
    // 主站点优先 setItem，其次 remove，再 read；多个 setItem 时取离读点最近的那个
    // （posKey 在 resetOnePos 与 savePos 都写过；savePos 才是 readPos 的同一对）
    const firstRead = reads[0];
    const mainWrite = writes
      .filter((u) => u.kind === 'write')
      .sort((a, b) => (firstRead ? Math.abs(a.line - firstRead.line) - Math.abs(b.line - firstRead.line) : a.line - b.line))[0];
    const main = mainWrite ?? writes[0] ?? reads[0]!;
    const removes = uses.filter((u) => u.kind === 'remove');
    const writeCount = writes.length - removes.length;
    const counts = [`${reads.length} 读`, `${writeCount} 写`, ...(removes.length ? [`${removes.length} 删`] : [])].join(' / ');
    const sites: ZoneSite[] = [
      { file: main.file, line: main.line, symbol: main.symbol, role: 'writer' as const, note: `${main.kind} ${keyText}` },
      ...uses
        .filter((u) => u !== main)
        .map((u) => ({ file: u.file, line: u.line, symbol: u.symbol, role: 'step' as const, note: `${u.kind} ${keyText}` })),
      ...(builder
        ? [{ file: builder.file, line: builder.line, symbol: builder.name, role: 'step' as const, note: `构造 ${builder.name}` }]
        : []),
    ].sort((a, b) => {
      if (a.role === 'writer') return -1;
      if (b.role === 'writer') return 1;
      return a.line - b.line;
    });
    zones.push({
      model: 'M15',
      label: MODEL_META.M15.label,
      value: [keyText],
      invariant: 'protocol',
      statement: both
        ? `字符串键协议：${keyText} 同时用于读/写（${counts}）；改拼法或构造器必须两边同步（类型系统不检查）`
        : `字符串键协议：${keyText} 只有${main.kind === 'read' ? '读' : main.kind === 'remove' ? '删' : '写'}、没有对端；若刚改名/拼错，另一侧会静默读不到`,
      writer: `${main.file}#${main.symbol}`,
      sites: sites.slice(0, maxSites),
      score: both ? 6 + uses.length : 4,
      confidence: 'inferred',
    });
  }

  // ---- M11 disposer 生命周期 ----
  // 形态：ctx.on('event', ...) 的返回值必须被 push/assign/return 收集，并在卸载时调用；
  // 裸 ctx.on(...) 是历史事故（dsh-selfevolve 2026-08-28 旁路审计）的直接形状。
  for (const d of input.disposers) {
    const sites: ZoneSite[] = [
      {
        file: d.file,
        line: d.line,
        symbol: d.symbol,
        role: 'writer',
        note: `${d.callee}('${d.event}')`,
      },
    ];
    if (d.collected !== 'bare') {
      sites.push({
        file: d.file,
        line: d.line,
        symbol: d.symbol,
        role: 'step',
        note: `收集 ${d.collected}${d.holder ? ` → ${d.holder}` : ''}`,
      });
    }
    if (d.cleanupLine) {
      sites.push({
        file: d.file,
        line: d.cleanupLine,
        symbol: d.cleanupSymbol ?? d.symbol,
        role: 'step',
        note: '调用 disposer',
      });
    }
    zones.push({
      model: 'M11',
      label: MODEL_META.M11.label,
      value: [`${d.callee}('${d.event}')`],
      invariant: 'lifecycle',
      statement:
        d.collected === 'bare'
          ? `生命周期：${d.callee}('${d.event}') 的 disposer 未收集（裸调用）；卸载后监听器会残留`
          : `生命周期：${d.callee}('${d.event}') 的 disposer 已收集（${d.collected}${d.holder ? ` → ${d.holder}` : ''}）` +
            (d.cleanupLine ? `，清理 @${d.cleanupLine}` : '；卸载时必须调用它'),
      writer: `${d.file}#${d.symbol}`,
      sites: sites.slice(0, maxSites),
      score: d.collected === 'bare' ? 6 : 4,
      confidence: 'inferred',
    });
  }

  // ---- M03 DOM 所有权/搬移 ----
  // 形态：源容器 querySelectorAll + 目标容器 appendChild（+ 搬前清目标层 + 源层空早退）。
  // 只有函数里出现 dataset/data-* 才认（否则只是普通 DOM 拼装，不是"一个 key 一个节点"的所有权）。
  const keySet = new Set(input.keySymbols);
  const seenMove = new Set<string>();
  for (const q of input.domQueries) {
    const symKey = `${q.file}#${q.symbol}`;
    if (!keySet.has(symKey)) continue;
    const appends = input.domAppends
      .filter((a) => a.file === q.file && a.symbol === q.symbol && a.targetExpr !== q.sourceExpr)
      .sort((a, b) => a.line - b.line);
    const a = appends[0];
    if (!a) continue;
    const clear = input.domClears.find(
      (c) => c.file === q.file && c.symbol === q.symbol && c.targetExpr === a.targetExpr && c.line <= a.line,
    );
    const early = input.domEarly.find(
      (e) =>
        e.file === q.file &&
        e.symbol === q.symbol &&
        e.line <= a.line &&
        (!q.varName || e.varName === q.varName),
    );
    const dedupe = `${q.file}|${q.symbol}|${q.sourceExpr}|${a.targetExpr}`;
    if (seenMove.has(dedupe)) continue;
    seenMove.add(dedupe);
    const sites: ZoneSite[] = [
      {
        file: q.file,
        line: q.line,
        symbol: q.symbol,
        role: 'writer',
        note: `取卡 ${q.sourceExpr}.querySelectorAll('${q.selector}')`,
      },
      ...(early
        ? [{ file: early.file, line: early.line, symbol: early.symbol, role: 'step' as const, note: `早退 ${early.cond}` }]
        : []),
      ...(clear
        ? [
            {
              file: clear.file,
              line: clear.line,
              symbol: clear.symbol,
              role: 'step' as const,
              note: `清层 ${clear.targetExpr}.${clear.prop}=''`,
            },
          ]
        : []),
      { file: a.file, line: a.line, symbol: a.symbol, role: 'step', note: `搬入 ${a.targetExpr}.appendChild` },
    ];
    zones.push({
      model: 'M03',
      label: MODEL_META.M03.label,
      value: [`${q.sourceExpr} → ${a.targetExpr}`],
      invariant: 'cardinality',
      statement:
        `DOM 搬移（${q.sourceExpr} → ${a.targetExpr}）：同一 key 只能有一个节点；只从源层取、搬前清目标层、源层空要早退；` +
        `否则同一 E-号出现两个节点（残影）` +
        (clear ? '' : '；⚠ 当前没看到搬前清层'),
      writer: symKey,
      sites: sites.slice(0, maxSites),
      score: 4 + (clear ? 2 : 0) + (early ? 2 : 0) + (clear ? 0 : -2),
      confidence: 'inferred',
    });
  }

  // ---- M10 双写/镜像 ----
  const stateWritesByValue = new Map<string, DualWrite[]>();
  for (const w of input.dualWrites) {
    if (w.kind !== 'state') continue;
    const arr = stateWritesByValue.get(w.target) ?? [];
    arr.push(w);
    stateWritesByValue.set(w.target, arr);
  }
  const seenPair = new Set<string>();
  for (const s of input.dualWrites) {
    if (s.kind !== 'state') continue;
    const doms = input.dualWrites.filter(
      (d) => d.kind === 'dom' && d.file === s.file && d.symbol === s.symbol && d.line !== s.line,
    );
    for (const d of doms) {
      const overlap = s.rhsIds.filter((id) => d.rhsIds.includes(id));
      if (overlap.length < 2) continue;
      const key = `${s.file}|${s.symbol}|${s.line}|${d.line}`;
      if (seenPair.has(key)) continue;
      seenPair.add(key);
      const sites: ZoneSite[] = [
        { file: s.file, line: s.line, symbol: s.symbol, role: 'writer', note: `写 ${s.target}` },
        { file: d.file, line: d.line, symbol: d.symbol, role: 'step', note: `写 ${d.target}` },
      ];
      zones.push({
        model: 'M10',
        label: MODEL_META.M10.label,
        value: overlap,
        invariant: 'consistency',
        statement:
          `同一份值写进两处（${s.target} + ${d.target}）：改一处必须同步另一处；` +
          `漏一处＝看到的位置和保存的位置不一致`,
        writer: `${s.file}#${s.symbol}`,
        sites: sites.slice(0, maxSites),
        score: 4 + Math.min(overlap.length, 4),
        confidence: 'inferred',
      });
    }
  }
  // M10b：state → localStorage 持久镜像（savePos 这类）
  const seenPersist = new Set<string>();
  for (const st of input.storageWrites) {
    for (const v of st.stateReads) {
      const allWriters = stateWritesByValue.get(v) ?? [];
      if (!allWriters.length) continue;
      // 展示：同文件里离持久化点最近的 3 个写者（让 savePos 卡片看到整条镜像链）
      const display = allWriters
        .filter((w) => w.file === st.file)
        .sort((a, b) => Math.abs(a.line - st.line) - Math.abs(b.line - st.line))
        .slice(0, 3);
      // 挂载：只有"真的调过本持久化函数"的写者才给它们自己挂一份；其余只展示、不挂载，
      // 否则 freezeLayout 会因为写过 POS 而被挂上 savePos 的持久镜像（读起来像它调了 savePos）。
      const attachSet = new Set(
        display.filter((w) => w.symbol === st.symbol || st.callers.includes(w.symbol)).map((w) => w.symbol),
      );
      const key = `${st.file}|${st.symbol}|${v}`;
      if (seenPersist.has(key)) continue;
      seenPersist.add(key);
      const sites: ZoneSite[] = [
        { file: st.file, line: st.line, symbol: st.symbol, role: 'writer', note: `存 ${st.keyText}` },
        ...display.map((w) => ({
          file: w.file,
          line: w.line,
          symbol: w.symbol,
          role: 'step' as const,
          note: `写 ${v}`,
          attach: attachSet.has(w.symbol),
        })),
      ];
      zones.push({
        model: 'M10',
        label: MODEL_META.M10.label,
        value: [v, 'localStorage'],
        invariant: 'consistency',
        statement:
          `${v} 是内存镜像、localStorage 是持久镜像（${st.keyText}）：` +
          `写 ${v} 之后必须保存；两处不同步＝刷新后位置/状态回退`,
        writer: `${st.file}#${st.symbol}`,
        sites: sites.slice(0, maxSites),
        score: 5,
        confidence: 'inferred',
      });
    }
  }

  // ---- M16 JS↔CSS 类协议 ----
  const cssByClass = new Map<string, CssClass[]>();
  for (const c of input.cssClasses) {
    const arr = cssByClass.get(c.className) ?? [];
    arr.push(c);
    cssByClass.set(c.className, arr);
  }
  const writesByClass = new Map<string, ClassWrite[]>();
  for (const w of input.classWrites) {
    const arr = writesByClass.get(w.className) ?? [];
    arr.push(w);
    writesByClass.set(w.className, arr);
  }
  for (const [cls, writes] of writesByClass) {
    const css = cssByClass.get(cls);
    if (!css?.length) continue;
    const bodyScoped = css.some((c) => /\bbody\b/.test(c.raw ?? ''));
    const modeLike = bodyScoped || /-mode$/.test(cls);
    const generic = GENERIC_CLASSES.has(cls);
    const sites: ZoneSite[] = [
      ...writes.map((w) => ({
        file: w.file,
        line: w.line,
        symbol: w.symbol,
        role: 'writer' as const,
        note: `JS 写 class ${cls}`,
      })),
      ...css.map((c) => ({ file: c.file, line: c.line, symbol: '', role: 'css' as const, note: `CSS 读 .${cls}` })),
    ];
    zones.push({
      model: 'M16',
      label: MODEL_META.M16.label,
      value: [cls],
      invariant: 'protocol',
      statement: bodyScoped
        ? `模式类 ${cls}：JS 写 body class、CSS 决定命中/显示；改名或改选择器必须两边同步`
        : `class ${cls}：JS 写、CSS 读；改名或改选择器必须两边同步（跨语言，编译器不检查）`,
      writer: `${writes[0]!.file}#${writes[0]!.symbol}`,
      sites: sites.slice(0, maxSites),
      // 模式类（body.anchor-mode 这类）比通用 UI 类值钱：它决定谁收事件/谁可见
      score: 2 + Math.min(writes.length, 4) + Math.min(css.length, 4) + (bodyScoped ? 4 : 0) + (modeLike ? 2 : 0) - (generic ? 3 : 0),
      confidence: 'inferred',
    });
  }

  return zones.sort(
    (a, b) => b.score - a.score || a.model.localeCompare(b.model) || a.value.join('|').localeCompare(b.value.join('|')),
  );
}

/** 每个符号该看到哪些 zone（写者和读者都挂同一份；一个符号最多 4 个） */
export function groupZonesBySymbol(zones: ModelZone[]): Map<string, ModelZone[]> {
  const out = new Map<string, ModelZone[]>();
  for (const z of zones) {
    const seen = new Set<string>();
    for (const s of z.sites) {
      if (!s.symbol || s.symbol === '@top' || s.attach === false) continue;
      const key = `${s.file}#${s.symbol}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const arr = out.get(key) ?? [];
      if (!arr.some((x) => x.model === z.model && x.value.join('|') === z.value.join('|'))) arr.push(z);
      arr.sort((a, b) => b.score - a.score);
      if (arr.length > 4) arr.length = 4;
      out.set(key, arr);
    }
  }
  return out;
}
