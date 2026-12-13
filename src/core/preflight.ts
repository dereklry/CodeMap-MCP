// codemap-shell v1 · models:auto · framework:161066a
/**
 * preflight（P1′ 核心）：改前一张卡——**单入口**。
 *
 * 立论（评分标准 §4 的实测）：C4 的 30 分「工具面与说明」早已拿满（31 个工具），
 * 但 200 条编辑里 **108 次「调了、但调的不是这一段」，准确 0 次**。所以缺的从来不是工具数量，
 * 是「把『我要改哪里』一句话换成『这个点上该守的 1–3 条』」的那一步。preflight 就是这一步：
 * 它自己不产生新判断，只把 code_map / 约束 / zone / impact / chains / 核验清单
 * 六样已经存在的东西，按 salience 分级拼成一张卡，并按 §5.6 记一条 `preflight.run` 事件——
 * **没有这条事件，C4 的「实测选择正确率」和评分表里承诺的『@ctl 已送达就不算漏调』永远取不到数**。
 *
 * 纪律：
 *   1. 纯确定性：不调 LLM、不联网；同样的库必须给同样的卡（可复算＝C6 的要求）。
 *   2. 只做送达，**不判对错**（判定是 constraint_check 的活）。
 *   3. 单卡 ≤8K，默认 1.5–2.5K；必看永不被总条数上限截掉（v2 §5.3）。
 *   4. 内部去重：同一条约束既是 own 又是 neighbor 只出现一次（own 优先）。
 *   5. 没有东西就如实说「未登记（不代表没有）」，不写"安全"。
 */

import path from 'node:path';
import type { SqliteDatabase } from '../store/sqlite.js';
import { appendEvent } from '../store/db.js';
import { codeMapData, resolveRoots } from './where.js';
import { impactData } from './impact.js';
import { chainsOf } from './chainview.js';
import { zonesOfEid } from './shared-zone.js';
import { checkConstraints } from './constraint-status.js';
import { readLinesCached } from './code-file.js';
import { SHELL_PROTOCOL_VERSION, parseCtlAnnotations, shellStatusFor } from './shell.js';
import {
  CAP,
  gradeAll,
  type ConstraintFacts,
  type Graded,
  type GradedZone,
  type Intent,
  type SalienceResult,
  type ZoneFacts,
} from './salience.js';

export interface PreflightTarget {
  eid: number;
  name: string;
  /** 项目相对路径 */
  file: string | null;
  line: number | null;
  project: string | null;
  absPath: string | null;
  module: string | null;
}

/**
 * 现场送达的三态（2026-10-27 起＝登记表口径）：**纳管与否看项目根的 codemap.shell.json，不看文件里出现过什么字**。
 *   none      ＝登记表里没这一条；文件里的 @ctl 只是示例，不核验、不冒充送达（计数进 exampleCtl）
 *   ok        ＝已纳管，且登记表协议版本／框架哈希都对得上，@ctl 是生效的现场送达
 *   stale     ＝已纳管但表头过期（协议旧／模型表改过）→ 提示 codemap shell sync
 *   unreadable＝文件读不到（跨项目未纳管/被删）
 */
export interface DeliveryState {
  state: 'none' | 'ok' | 'stale' | 'unreadable';
  /** 生效的 @ctl 条数（state=ok/stale 才有意义） */
  annotated: number;
  /** 未纳管时的 @ctl 行数：是示例/散文，mount 登记后才会生效 */
  exampleCtl: number;
  models: string[];
  /**
   * 生效申报的**原样四件**（≤3 条上卡，其余只计数）——v3 起注释里没有正文，
   * 所以"不需调用就能看到"兑现的是：类别／E 号／这一行的角色／注释里那句命令。
   */
  items: Array<{ line: number; model: string; role: string | null; id: string | null; cmd: string | null }>;
  /** 登记表绝对路径（没有表＝null） */
  registry: string | null;
  /** 这个文件在登记表里的行号（点过去看的那一行） */
  line: number | null;
  /** v1 残留的头部壳块注释行号：只提示，不影响判定 */
  legacyHeader: number | null;
  /** 登记表读不了／JSON 坏了 */
  error: string | null;
  staleReason: string | null;
}

export interface PreflightData {
  input: string;
  intent: Intent | null;
  focus: PreflightTarget | null;
  /** 其余候选落点（只给名字与位置，不再展开——不然就成了第二个 code_map） */
  others: PreflightTarget[];
  /**
   * 焦点上没有必看、但**备选落点上有**时的提示。
   * 故意不自动改判：落点排序的唯一事实源是 code_map，preflight 劫持它会让两张卡对不上。
   * 只做一件事——把"你问的点没规则、第三个候选有 L1"这件事摆到眼前，改不改由人/AI 决定。
   */
  alt: Array<{ eid: number; name: string; l1: number; zones: number }>;
  salience: SalienceResult;
  /** 计数（渲染层按 CAP 截，卡片要如实说"另 N 条"） */
  counts: { must: number; should: number; optional: number };
  /** own＝规则就长在焦点符号上；neighbor＝来自依赖方/邻近点。两者混不得：E-51 实测 own 0／neighbor 5。 */
  ownCount: number;
  neighborCount: number;
  impact: { callers: number; files: string[]; tests: string[] } | null;
  chains: { hits: number; sinks: string[]; hidden: number; nearestDepth: number | null } | null;
  verify: { tests: string[]; asserts: number; cmd: string | null };
  /** 现场送达现状（@ctl）——C4「该调没调」的豁免依据就从这里取数 */
  delivery: DeliveryState;
  unknowns: string[];
  next: string;
}

export interface PreflightOpts {
  query?: string;
  eid?: number;
  project?: string;
  intent?: Intent;
  /** 落点候选上限（默认 3） */
  limit?: number;
  /**
   * 记账来源，写进 preflight.run。缺省 `call`＝真的有人在改代码前看了这张卡；
   * 基准/自检脚本必须显式传别的值（如 `selfcheck`），否则"采用率"会被自己跑的分母灌满。
   */
  via?: string;
}

const CTL_RE = /@ctl\b/;

/**
 * 生命周期过滤：`supersede` 过（status=retired）的约束**不再送达**。
 * 2026-10-27 实测的漏口：E-9459 已 retired，preflight 卡上仍把它列成"该看"——
 * 闸（check.ts）跳过了 retired，查询面没跳＝退场只退一半，卡会继续冒充"这里有条规矩"。
 */
const NOT_RETIRED = `COALESCE((SELECT json_extract(value,'$') FROM element_fields WHERE eid=c.eid AND key='status'),'') <> 'retired'`;

function parseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || !raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

/**
 * 一个符号身上的约束（own）：`constraint --references--> symbol`。
 * 与 chainview 同一口径（边方向是约束在 src，符号在 dst——按 dst 侧查），
 * 额外兜 `symbol_eid` 字段：bugfix_record 写了 symbol_eid 但边还没建成的，也算在这个点上。
 */
function ownConstraints(db: SqliteDatabase, eid: number): ConstraintFacts[] {
  const rows = db
    .prepare(
      `SELECT DISTINCT c.eid, c.name,
              (SELECT json_extract(value,'$') FROM element_fields WHERE eid=c.eid AND key='kind') kind,
              (SELECT json_extract(value,'$') FROM element_fields WHERE eid=c.eid AND key='statement') statement,
              (SELECT json_extract(value,'$') FROM element_fields WHERE eid=c.eid AND key='site') site,
              (SELECT json_extract(value,'$') FROM element_fields WHERE eid=c.eid AND key='confidence') confidence,
              (SELECT json_extract(value,'$') FROM element_fields WHERE eid=c.eid AND key='tier') tier,
              (SELECT json_extract(value,'$') FROM element_fields WHERE eid=c.eid AND key='basis') basis,
              (SELECT json_extract(value,'$') FROM element_fields WHERE eid=c.eid AND key='symptom') symptom,
              (SELECT json_extract(value,'$') FROM element_fields WHERE eid=c.eid AND key='commit') commit_hash,
              (SELECT json_extract(value,'$') FROM element_fields WHERE eid=c.eid AND key='attention') attention,
              (SELECT json_extract(value,'$') FROM element_fields WHERE eid=c.eid AND key='tests') tests,
              (SELECT json_extract(value,'$') FROM element_fields WHERE eid=c.eid AND key='tests_assert') tests_assert,
              (SELECT json_extract(value,'$') FROM element_fields WHERE eid=c.eid AND key='contract') contract
       FROM elements c
       WHERE c.type = 'constraint' AND c.deleted_at IS NULL AND c.state != 'missing'
         AND ${NOT_RETIRED}
         AND (EXISTS (SELECT 1 FROM relations r WHERE r.src = c.eid AND r.dst = ? AND r.kind = 'references' AND r.status = 'active')
              OR (SELECT json_extract(value,'$') FROM element_fields WHERE eid=c.eid AND key='symbol_eid') = ?)`,
    )
    .all(eid, String(eid)) as Array<{
    eid: number;
    name: string;
    kind: string | null;
    statement: string | null;
    site: string | null;
    confidence: string | null;
    tier: string | null;
    basis: string | null;
    symptom: string | null;
    commit_hash: string | null;
    attention: string | null;
    tests: string | null;
    tests_assert: string | null;
    contract: string | null;
  }>;
  return rows.map((r) => ({
    eid: r.eid,
    kind: r.kind ?? '',
    statement: r.statement ?? '',
    site: r.site ?? '',
    tier: r.tier ?? 'auto',
    ...(r.basis ? { basis: r.basis } : {}),
    ...(r.confidence ? { confidence: r.confidence } : {}),
    ...(r.symptom ? { symptom: r.symptom } : {}),
    ...(r.commit_hash ? { commit: r.commit_hash } : {}),
    ...(r.attention ? { attention: r.attention } : {}),
    ...(r.tests ? { tests: parseJson<string[]>(r.tests, []) } : {}),
    ...(r.tests_assert ? { testsAssert: parseJson<string[]>(r.tests_assert, []) } : {}),
    ...(r.contract === 'caller' || r.contract === 'callee' ? { contract: r.contract } : {}),
    scope: 'own' as const,
  }));
}

/** 该符号是否站在写路径上：抽取给的 sinks 非空（db/storage/dom/state/http/stdout 终点） */
function onWritePath(db: SqliteDatabase, eid: number): boolean {
  const r = db
    .prepare("SELECT value FROM element_fields WHERE eid = ? AND key = 'sinks'")
    .get(eid) as { value: string } | undefined;
  if (!r) return false;
  // @ctl M04 E-9458 守卫-使用 · codemap shell why E-9458 @ctl-end
  const arr = parseJson<unknown[]>(r.value, []);
  return Array.isArray(arr) && arr.length > 0;
}

/** zone → 分级用的事实：这个符号是写者还是参与者（writer 字段是 `file#symbol`） */
function zonesAsFacts(db: SqliteDatabase, target: PreflightTarget): ZoneFacts[] {
  const views = zonesOfEid(db, target.eid);
  const keyFile = target.file ?? '';
  return views.map((z) => {
    const byWriterKey = !!z.writer && z.writer === `${keyFile}#${target.name}`;
    const bySite = z.sites.some((s) => s.role === 'writer' && s.symbol === target.name && s.file === keyFile);
    return {
      model: z.model,
      label: z.label,
      invariant: z.invariant,
      value: z.value,
      statement: z.statement,
      writer: z.writer,
      isWriter: byWriterKey || bySite,
      sites: z.sites.length,
    };
  });
}

/**
 * 现场送达：目标文件里已有的 @ctl 标注。
 * **判定口径与 shellCheckFile 一致——按登记表条目判（`shellStatusFor`），不按"文件里出现过 codemap-shell 这几个字"，
 * 也不按 v1 那行头部壳块注释**（2026-10-27 起纳管状态全在项目根的 codemap.shell.json 里）。
 * 未纳管时文件里的 @ctl 只是示例，单独计 exampleCtl，不冒充送达。
 */
function deliveryOf(abs: string | null): DeliveryState {
  const out: DeliveryState = {
    state: 'none',
    annotated: 0,
    exampleCtl: 0,
    models: [],
    items: [],
    registry: null,
    line: null,
    legacyHeader: null,
    error: null,
    staleReason: null,
  };
  if (!abs) return out;
  const lines = readLinesCached(abs);
  // @ctl M04 E-9481 守卫-使用 · codemap shell why E-9481 @ctl-end
  if (!lines) {
    out.state = 'unreadable';
    return out;
  }
  const text = lines.join('\n');
  const st = shellStatusFor(abs, text);
  out.registry = st.registry;
  out.line = st.line;
  out.legacyHeader = st.legacyHeader;
  out.error = st.error;
  if (!st.mounted) {
    // 未纳管：这里的 @ctl 是示例/散文，不核验、不入库（与 shell check 同口径），只提示"登记后即生效"
    for (const l of lines) if (CTL_RE.test(l)) out.exampleCtl += 1;
    return out;
  }
  for (const a of parseCtlAnnotations(text)) {
    out.annotated += 1;
    if (!out.models.includes(a.model)) out.models.push(a.model);
    out.items.push({ line: a.line, model: a.model, role: a.role ?? null, id: a.id ?? null, cmd: a.cmd ?? null });
  }
  out.models.sort();
  const reasons: string[] = [];
  if (st.versionOld) reasons.push(`登记表协议 v${st.registryVersion} 低于当前 v${SHELL_PROTOCOL_VERSION}`);
  if (st.hashStale) reasons.push('登记表 framework 哈希与当前 FRAMEWORK 不一致（模型表改过）');
  out.state = reasons.length ? 'stale' : 'ok';
  out.staleReason = reasons.length ? reasons.join('；') : null;
  return out;
}

/**
 * 轻探针：备选落点上有没有「值得改判」的东西（L1 条数 + zone 个数）。
 * 只数两样，不跑整套分级——备选最多 3 个，每个 2 条查询，保持热路径便宜。
 */
function lightMustProbe(db: SqliteDatabase, eid: number): { l1: number; zones: number } {
  const l1 = (
    db
      .prepare(
        `SELECT COUNT(*) c FROM elements c
         WHERE c.type = 'constraint' AND c.deleted_at IS NULL AND c.state != 'missing'
          AND ${NOT_RETIRED}
           AND (SELECT json_extract(value,'$') FROM element_fields WHERE eid=c.eid AND key='tier') = 'bugfix'
           AND (EXISTS (SELECT 1 FROM relations r WHERE r.src = c.eid AND r.dst = ? AND r.kind = 'references' AND r.status = 'active')
                OR (SELECT json_extract(value,'$') FROM element_fields WHERE eid=c.eid AND key='symbol_eid') = ?)`,
      )
      .get(eid, String(eid)) as { c: number }
  ).c;
  return { l1, zones: zonesOfEid(db, eid).length };
}

/** 把「我要改哪里」解析成一个焦点 + 若干备选落点（落点全部走 code_map 那套确定性排序） */
function resolveTargets(db: SqliteDatabase, opts: PreflightOpts): { focus: PreflightTarget | null; others: PreflightTarget[]; hint: string | null } {
  const roots = resolveRoots(db);
  if (opts.eid != null) {
    const row = db
      .prepare('SELECT eid, name, type, project_id FROM elements WHERE eid = ? AND deleted_at IS NULL')
      .get(opts.eid) as { eid: number; name: string; type: string; project_id: number | null } | undefined;
    if (!row) return { focus: null, others: [], hint: `没有 E-${opts.eid}：先 element_search 找编号。` };
    const loc = db.prepare('SELECT path, start_line FROM code_locations WHERE eid = ? LIMIT 1').get(row.eid) as
      | { path: string; start_line: number }
      | undefined;
    const proj = row.project_id != null ? roots.byProject.get(row.project_id) : undefined;
    const file =
      loc?.path ??
      (db.prepare("SELECT json_extract(value,'$') v FROM element_fields WHERE eid = ? AND key = 'file'").get(row.eid) as { v: string } | undefined)?.v ??
      null;
    return {
      focus: {
        eid: row.eid,
        name: row.name,
        file,
        line: loc?.start_line ?? null,
        project: proj?.name ?? null,
        absPath: proj && file ? path.join(proj.abs, file) : null,
        module: null,
      },
      others: [],
      hint: row.type === 'constraint' ? `E-${row.eid} 是一条约束而不是代码点：要看它守在哪，用 constraint-status / element_get 的 site。` : null,
    };
  }
  const wd = codeMapData(db, opts.query ?? '', { project: opts.project, limit: Math.max(1, Math.min(5, opts.limit ?? 3)) });
  const flat: PreflightTarget[] = [];
  for (const c of wd.candidates) {
    for (const s of c.symbols) {
      if (flat.some((f) => f.eid === s.eid)) continue;
      flat.push({
        eid: s.eid,
        name: s.name,
        file: c.file,
        line: s.line,
        project: c.project,
        absPath: c.absPath,
        module: c.module?.name ?? null,
      });
    }
  }
  if (!flat.length) return { focus: null, others: [], hint: wd.hint ?? '没有落点：给标识符/模块名，或先 codemap extract。' };
  return { focus: flat[0]!, others: flat.slice(1, 4), hint: null };
}

export function preflightData(db: SqliteDatabase, opts: PreflightOpts): PreflightData & { hint: string | null } {
  const input = opts.eid != null ? `E-${opts.eid}` : (opts.query ?? '');
  const { focus, others, hint } = resolveTargets(db, opts);
  const empty = gradeAll([], [], { symbolName: '', writePath: false, dependents: 0 }, opts.intent);

  if (!focus) {
    // 没落点也要入账：这条正是 C4「该调没调／调了没找到」与"未登记≠安全"要看的数据
    try {
      appendEvent(db, 'preflight.run', {
        input,
        via: opts.via ?? 'call',
        intent: opts.intent ?? null,
        project: opts.project ?? null,
        focus: null,
        others: [],
        shown: [],
        counts: { must: 0, should: 0, optional: 0 },
        ctl: { mounted: false, annotated: 0 },
        unregistered: true,
      });
    } catch {
      /* 记账失败不影响送达主功能 */
    }
    return {
      input,
      intent: opts.intent ?? null,
      focus: null,
      others: [],
      alt: [],
      salience: empty,
      counts: { must: 0, should: 0, optional: 0 },
      ownCount: 0,
      neighborCount: 0,
      impact: null,
      chains: null,
      verify: { tests: [], asserts: 0, cmd: null },
      delivery: { state: 'none', annotated: 0, exampleCtl: 0, models: [], items: [], registry: null, line: null, legacyHeader: null, error: null, staleReason: null },
      unknowns: ['没有解析到落点'],
      next: hint ?? '给一个符号名/E-号，或先 codemap extract 这个项目。',
      hint: hint ?? null,
    };
  }

  const imp = impactData(db, focus.eid, { depth: 1, limit: 12 });
  const chainRep = chainsOf(db, focus.eid, 3, false, '');

  /**
   * 写路径判据（规则③ 的前提）——两个同源事实取或：
   *   1. `code_symbol.sinks` 字段非空；
   *   2. 该符号自己就是把数据写出去那一步（某条链上 myDepth＝0）。
   * 只认 ①会漏：E-51 writeFieldsMerge 的链终点是 db:element_fields，但没有 sinks 字段，
   * 结果它身上的 VERSION/IDEMPOTENT 被降到「可选」（10-26 实测）。链与 sinks 都出自同一次抽取，
   * 取或不会引入新判断，只是把已经抽到的事实用上。
   */
  const ctx = {
    symbolName: focus.name,
    writePath: onWritePath(db, focus.eid) || chainRep.hits.some((h) => h.myDepth === 0),
    dependents: imp?.nodes.length ?? 0,
    // 规则⑪：同文件但离焦点 >200 行的"该看"降为可选（只影响 should，必看不动）
    focusFile: focus.file ?? null,
    focusLine: focus.line ?? null,
  };

  // own + neighbor 合并去重（own 优先：同一规则既长在这个点上、又出现在依赖方身上时，只说一次）
  const own = ownConstraints(db, focus.eid);
  const seen = new Set(own.map((c) => c.eid));
  const neighbor: ConstraintFacts[] = (imp?.constraints ?? [])
    .filter((c) => !seen.has(c.eid))
    .map((c) => {
      seen.add(c.eid);
      return {
        eid: c.eid,
        kind: c.kind,
        statement: c.statement,
        site: c.site,
        tier: c.tier ?? 'auto',
        state: c.state,
        ...(c.note ? { note: c.note } : {}),
        scope: 'neighbor' as const,
        on: c.on,
      };
    });

  // 现行状态（形态还在不在）——只核 own，别在热路径上扫全库
  const states = checkConstraints(db, own.map((c) => c.eid));
  const ownWithState = own.map((c) => {
    const s = states.get(c.eid);
    return s ? { ...c, state: s.state, ...(s.note ? { note: s.note } : {}) } : c;
  });

  const zones = zonesAsFacts(db, focus);
  const salience = gradeAll([...ownWithState, ...neighbor], zones, ctx, opts.intent);

  const sinks = [...new Set(chainRep.hits.map((h) => `${h.sinkKind}:${h.target}`))].slice(0, 4);
  const nearest = chainRep.hits.reduce<number | null>((m, h) => (m == null || h.myDepth < m ? h.myDepth : m), null);

  // 验证腿：受影响测试 + 有断言的条数 + 可直接跑的核验命令
  const tests = [
    ...new Set([
      ...(imp?.tests ?? []),
      ...ownWithState.flatMap((c) => [...(c.tests ?? []), ...(c.testsAssert ?? [])]),
    ]),
  ].slice(0, 6);
  const asserts = ownWithState.filter((c) => (c.testsAssert?.length ?? 0) > 0).length;

  const delivery = deliveryOf(focus.absPath ?? null);
  // 焦点上没必看时才探备选（有必看就没必要分心）
  const alt = salience.must.length
    ? []
    : others
        .map((o) => ({ eid: o.eid, name: o.name, ...lightMustProbe(db, o.eid) }))
        .filter((x) => x.l1 > 0 || x.zones > 0)
        .slice(0, 2);
  const unknowns: string[] = [];
  if (salience.optional.length) unknowns.push(`可选 ${salience.optional.length} 条未展开（include 才给全文）`);
  if (chainRep.hidden) unknowns.push(`同终点另有 ${chainRep.hidden} 条链未展开`);
  const inferred = ownWithState.filter((c) => c.confidence === 'inferred' || c.tier === 'infer').length;
  if (inferred) unknowns.push(`${inferred} 条为推断得出，未经现场核验`);
  const notOk = ownWithState.filter((c) => c.state === 'stale' || c.state === 'changed').length;
  if (notOk) unknowns.push(`${notOk} 条形态与代码已不一致（卡里已按必看列出）`);
  // 未纳管这件事已经由「现场」行明写，不在 unknowns 里重复（unknowns 只放卡上没说过的不确定性）
  if (delivery.state === 'stale') unknowns.push(`本文件的纳管已过期（${delivery.staleReason}）：@ctl 可能是旧口径，先 codemap shell sync 再看`);
  if (delivery.error) unknowns.push(`登记表读不了（${delivery.error}）：现场送达无法判定`);

  const data: PreflightData & { hint: string | null } = {
    input,
    intent: opts.intent ?? null,
    focus,
    others,
    alt,
    salience,
    counts: { must: salience.must.length, should: salience.should.length, optional: salience.optional.length },
    ownCount: ownWithState.length,
    neighborCount: neighbor.length,
    impact: imp
      ? {
          callers: imp.nodes.length,
          files: [...new Set([...imp.files, ...(focus.file ? [focus.file] : [])])].slice(0, 8),
          tests: imp.tests.slice(0, 6),
        }
      : null,
    chains: { hits: chainRep.hits.length, sinks, hidden: chainRep.hidden, nearestDepth: nearest },
    verify: {
      tests,
      asserts,
      cmd: focus.file ? `codemap constraints check ${focus.file.replace(/\\/g, '/')}` : null,
    },
    delivery,
    unknowns,
    next: salience.must.length
      ? '先读必看那几条（带理由），再按该看下钻；不要先 grep 全仓'
      : salience.unregistered
        ? '这个点未登记约束：改前用 constraint_declare 立规矩，或 shell mount 该文件后补 @ctl 申报'
        : '按该看逐条 element_get 下钻；改后跑 verify.cmd',
    hint: hint ?? null,
  };

  // §5.6：读工具记轻量事件（与 view_get 同例外，不进写批次）。
  // 只记「问了什么、实际给出了哪几条、什么级」——**不记源码正文**，也正因为有这条，
  // C4 的「及时性」与「@ctl 已送达就不算漏调」才第一次有了可取数的地方。
  try {
    appendEvent(db, 'preflight.run', {
      input,
      via: opts.via ?? 'call',
      intent: opts.intent ?? null,
      project: opts.project ?? null,
      focus: focus.eid,
      others: others.map((o) => o.eid),
      shown: [
        ...salience.must.slice(0, CAP.must).map((g) => ({ eid: (g as Graded).eid ?? null, level: 'must', kind: (g as Graded).kind ?? (g as GradedZone).model })),
        ...salience.should.slice(0, CAP.should).map((g) => ({ eid: (g as Graded).eid ?? null, level: 'should', kind: (g as Graded).kind ?? (g as GradedZone).model })),
      ],
      counts: data.counts,
      ctl: { state: delivery.state, annotated: delivery.annotated, example: delivery.exampleCtl },
      unregistered: salience.unregistered,
    });
  } catch {
    /* 记账失败不影响的送达主功能 */
  }
  return data;
}
