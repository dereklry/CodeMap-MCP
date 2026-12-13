/**
 * 效应终点（sink）规则表——逻辑链条的"终点"判定，与扫描算法解耦。
 *
 * 通用性纪律（用户 2026-10-23 明确提醒：要通用规则，不要为了适应 CodeMap 项目的特点）：
 * ① **类别是抽象的**：写数据集／写外部存储／改可变绑定／写输出流／写响应／改用户界面——这六类跟框架无关，
 *    任何语言都有对应物（Python 的 `cursor.execute('UPDATE …')` 是 db，`os.environ[k]=…` 是 state，`print` 是 stdout）。
 * ② **语言特征只是表里的数据**：加一门语言或一个框架＝往表里追加一条规则，**不改 chains.ts 的算法**。
 * ③ **只登记本机实测过的模式**：没验证过的写法一律不写进表（假通用比缺口更坏——表会骗下游 AI）。
 *    所以这张表现在只有 TS/JS/浏览器/Node 的条目，因为被分析的代码只有这一类；换仓就在此追加。
 */

export type EffectKind = 'db' | 'storage' | 'state' | 'stdout' | 'http' | 'dom';

export interface Effect {
  kind: EffectKind;
  /** 终点标识：表名／存储键／被改写的绑定名／被改的属性——聚焦（focus）用的就是它 */
  target: string;
}

/** 调用形态（已从 AST 抽平，规则表不依赖 ts 类型） */
export interface CallShape {
  /** 完整点号文本，如 `localStorage.setItem`、`db.prepare`、`el.classList.toggle` */
  callee: string;
  /** 首参的字符串字面量（SQL 之类），非字面量则 null */
  firstLiteral: string | null;
  /** 首参的可读提示：字面量原值／函数名／截断文本 */
  firstHint: string;
}

/** 赋值形态 */
export interface AssignShape {
  /** 被赋值表达式的最左标识符：`POS` 、`pop`（来自 `pop.hidden = …`）——用于判定"是否项目级绑定" */
  base: string;
  /** 显示用标识（`$('#linkForm').hidden` 里希望给下游看到的是 `#linkForm`，不是 `$`） */
  label?: string;
  /** 属性名（`pop.hidden` → `hidden`）；纯标识符赋值时缺省 */
  prop?: string;
  /** 是否下标赋值（`POS[eid] = …`）——这类同样是在改共享状态 */
  indexed: boolean;
}

/** 只读一次、编译一次 */
const SQL_WRITE = /\b(?:INSERT\s+INTO|REPLACE\s+INTO|UPDATE|DELETE\s+FROM)\s+([`"']?)([A-Za-z_]\w*)/i;

/** 从写类 SQL 里取表名；SELECT 不算终点（读不改世界） */
export function tableOfSql(sql: string): string | null {
  const m = SQL_WRITE.exec(sql);
  if (!m) return null;
  const t = m[2]!.toLowerCase();
  return t === 'set' || t === 'where' ? null : t;
}

interface CallRule {
  kind: EffectKind;
  test: RegExp;
  /** 终点标识怎么取：'arg'＝首参提示；'sql'＝首参 SQL 里的表名；'callee'＝被调用对象本身 */
  targetFrom: 'arg' | 'sql' | 'callee';
}

/** 调用类规则表（追加语言/框架就加在这里） */
const CALL_RULES: CallRule[] = [
  { kind: 'storage', test: /^(localStorage|sessionStorage)\.setItem$/, targetFrom: 'arg' },
  { kind: 'db', test: /\.prepare$|\.execute$|\.exec$|\.query$/, targetFrom: 'sql' },
  { kind: 'stdout', test: /^process\.stdout\.write$|^console\.(log|error|warn)$/, targetFrom: 'callee' },
  { kind: 'http', test: /^(?:res|response)\.(?:json|end|write)$/, targetFrom: 'callee' },
  { kind: 'dom', test: /\.classList\.(?:add|remove|toggle)$/, targetFrom: 'callee' },
];

/** DOM 上算"改用户界面"的属性（Web 平台事实；别的环境在规则表里加对应物） */
const UI_PROPS = new Set([
  'innerHTML',
  'outerHTML',
  'textContent',
  'value',
  'hidden',
  'disabled',
  'style',
  'dataset',
  'src',
  'href',
]);

/** 一个调用产生了哪些终点效应 */
export function callEffects(s: CallShape): Effect[] {
  const out: Effect[] = [];
  for (const r of CALL_RULES) {
    if (!r.test.test(s.callee)) continue;
    if (r.targetFrom === 'sql') {
      const table = s.firstLiteral ? tableOfSql(s.firstLiteral) : null;
      if (table) out.push({ kind: r.kind, target: table });
      continue;
    }
    if (r.targetFrom === 'callee') {
      out.push({ kind: r.kind, target: s.callee.startsWith('process') || s.callee.startsWith('console') ? 'stdout' : s.callee.split('.').slice(0, 2).join('.') });
      continue;
    }
    out.push({ kind: r.kind, target: s.firstHint || '?' });
  }
  return out;
}

/**
 * 一次赋值产生了哪些终点效应。
 * `base` 必须是**项目级可变绑定**（顶层 let/var）才算 state 效应——局部变量的赋值不外泄，不算链条终点。
 */
export function assignEffects(a: AssignShape, globals: Set<string>): Effect[] {
  const label = a.label ?? a.base;
  if (!a.prop) {
    return globals.has(a.base) ? [{ kind: 'state', target: a.base }] : [];
  }
  if (UI_PROPS.has(a.prop)) {
    return [{ kind: 'dom', target: `${label}.${a.prop}` }];
  }
  // `POS[eid] = …` 这种下标写：改的仍是那个共享容器（方块位置的真实写法，2026-10-23 实测补）
  if (a.indexed && globals.has(a.base)) {
    return [{ kind: 'state', target: a.base }];
  }
  return [];
}
