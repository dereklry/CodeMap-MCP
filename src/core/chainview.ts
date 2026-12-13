/**
 * 链的读侧视图（v3）：给定一个代码元素，列出它被哪几条链抽到、沿途哪些点带注释。
 *
 * 立论（2026-10-23 讨论）：代码的逻辑链条有终点（写库／写 localStorage／改共享状态／改 DOM／写输出），
 * 到了终点这条链就该结束。于是从终点反向可达得到若干条链；A 若被 L1、L3、L6 抽到，
 * 改 A 之前就该看到这三条链——注释稀疏（本仓 doc 覆盖约 3%），但沿链聚合后
 * 一条链上只要有一个点写了 why，整条链就带上了理由。
 *
 * 分界线（别搞错）：链的成员关系由 AST 确定＝EXTRACTED；
 * 「这条链与你正在改的东西有关」是提示不是结论＝INFERRED。所以这里只列影响范围，不替你判断该不该改。
 */

import type { SqliteDatabase } from '../store/sqlite.js';
import { checkConstraints } from './constraint-status.js';
import { assumptionsOf, checkCallerContracts, type AssumptionReport, type CallerCheck } from './assumptions.js';

export interface ChainMember {
  key: string;
  eid: number | null;
  name: string;
  file: string;
  line: number;
  depth: number;
  parent?: string | null;
  via?: 'calls' | 'triggers' | null;
}

export interface ChainHit {
  flowEid: number;
  flowName: string;
  sinkKind: string;
  target: string;
  members: number;
  /** 我这个元素离终点的跳数：0＝我自己就是把数据写出去的那一步 */
  myDepth: number;
  myLine: number | null;
  /** 终点落点（哪个符号的哪一行真的写出去） */
  sinkAt: Array<{ key: string; line: number }>;
  /** 触发入口（事件注册的选择器） */
  entries: string[];
  /** 互斥组按**赋值点**列（一个终点可能被多处一起改写，合成一组会谎报互斥范围） */
  stateGroups: Array<{ host: string; line: number; flags: string[] }>;
  truncated: boolean;
  /** 沿途带注释的点（档 2：原文照抄，出口才截）。自己不算"沿途"——自己的注释单独给 */
  annotated: Array<{ key: string; name: string; file: string; line: number; depth: number; doc: string }>;
  /** 我自己身上写的注释（每条链头部只显示一次，不重复占八遍） */
  selfDoc: string;
  /** 链上其余成员（没注释的，给名字与行号即可） */
  rest: Array<{ name: string; file: string; line: number; depth: number }>;
  /** 我从这里走到终点的具体路径（沿 parent 指针回溯；链＝路径，不是可达集） */
  path: Array<{ name: string; file: string; line: number; depth: number; via: string | null; eid: number | null }>;
  /** 这条路径上的约束门（v5 P0）：改路径上任一点都可能破的那几条规则 */
  constraints: Array<ConstraintView & { at: string }>;
  /** 这条路径碰过的值（写＝kind:target，读＝read:名字）——focus 二级寻址就筛它 */
  pathValues: string[];
  /** 同终点下没展开的其他分支点数 */
  branches: number;
  /** 有用性分：注释×3＋入口2＋互斥组3＋我站在终点1。闸按它排序，不按长度 */
  value: number;
  /** 非空＝无货链（'大而空'／'短而空'），默认折叠成一行提示，all=1 才展开 */
  junk: string;
}

/**
 * 无货判定阈值（2026-10-23 实测本仓 85 条链定的，不是拍脑袋）：
 * 空大链 12 条（≥9 点且注释／入口全无，如 dom:el.classList 16 点 0 注释）、
 * 空短链 6 条（≤3 点且三样全无，如 http:http-response 2 点），
 * 而 ≥13 点却只有 ≤1 注释的 22 条薄链吃掉全部成员点次的 **50%**。
 * 注意别拿长度当判据：全场最有价值的 state:MOVE_MODE 只有 2 个点（带 3 入口＋2 互斥组）。
 */
const JUNK_BIG = 9;
const JUNK_SHORT = 3;

/**
 * chainsOf 的返回：hits＝该显示的链；hidden＝被价值闸折叠掉的条数。
 * **数据一条没删**，只是不占 AI 的上下文——all=true 时原样给出。
 */
export interface ChainReport {
  hits: ChainHit[];
  hidden: number;
  hiddenSample: string[];
  /** 被问的这个元素自己身上的约束（它可能不在任何链上，但仍有"不能破的规则"） */
  selfConstraints: ConstraintView[];
  /** P1 同目标：与这个点写同一张表/同一个 key 的**其他**约束（改一处要想另一处） */
  sameTarget: Array<{ target: string; eids: number[] }>;
  /**
   * P2 依赖假设：这一点对外**提供**的保证（它身上的约束）＋ 谁在按旧保证写（调用方里的线索）。
   * 关注的是"改 A 会不会把 B 改坏"，不是 A 自己改得对不对。
   */
  assumptions: AssumptionReport;
  /** P4 契约核验：调用点实参是否满足 A 的调用方义务 */
  contractChecks: CallerCheck[];
}

/** 一条约束在回答里的样子（P1 加：现行状态、依赖者、测试覆盖） */
export interface ConstraintView {
  eid: number;
  kind: string;
  statement: string;
  site: string;
  confidence: string;
  /** L1＝bugfix（真实事故）；L2＝auto（自动建议） */
  tier?: string;
  /** code/comment/declared/bugfix/infer */
  basis?: string;
  symptom?: string;
  commit?: string;
  attention?: string;
  state?: 'ok' | 'changed' | 'stale' | 'unknown';
  note?: string;
  callers?: number;
  tests?: string[];
  /** P3-2 断言级覆盖 */
  testsAssert?: string[];
  /** P3-3 契约方向（caller＝要求调用方；callee＝对外承诺） */
  contract?: 'caller' | 'callee';
  /** P2 意图：own＝规则就长在你改的点上（改它=改规则，属正常）；neighbor＝别处的规则（别顺手破坏） */
  scope?: 'own' | 'neighbor';
  /** 内部：约束所指的符号 eid（算依赖者/同目标用，不进渲染） */
  symEid?: number;
}

/** 注释在出口截断（入库存原文），与 codegraph 的「入库不截、出口截」同策略 */
const DOC_CLIP = 150;
const MAX_ANNOTATED = 3;

/** element_fields.value 存的是「值本身的 JSON」（见 constraints.ts 同一口径），直接 parse */
function parseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || !raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function chainsOf(db: SqliteDatabase, eid: number, max: number = 8, all: boolean = false, focus: string = ''): ChainReport {
  const self = db.prepare('SELECT eid, name, type FROM elements WHERE eid = ? AND deleted_at IS NULL').get(eid) as
    | { eid: number; name: string; type: string }
    | undefined;
  if (!self) return { hits: [], hidden: 0, hiddenSample: [], selfConstraints: [], sameTarget: [], assumptions: { provided: [], dependents: [] }, contractChecks: [] };
  const myLoc = db.prepare('SELECT path, start_line FROM code_locations WHERE eid = ? LIMIT 1').get(eid) as
    | { path: string; start_line: number }
    | undefined;
  const myKey = myLoc ? `${myLoc.path}#${self.name}` : '';

  // 一次把全部 doc 拉进表：链视图只读，不做逐成员查询
  const docByEid = new Map<number, string>();
  for (const r of db
    .prepare(`SELECT eid, json_extract(value, '$') d FROM element_fields WHERE key = 'doc'`)
    .all() as Array<{ eid: number; d: string | null }>) {
    if (r.d) docByEid.set(r.eid, r.d);
  }

  /**
   * 约束点（v5 P0）：约束元素 --references--> 符号。一次全取，按"被约束的符号 eid"建索引；
   * 只在回答里出"与这条链/这个点有关"的那几条（默认纪律：宁可少给）。
   */
  type ConsRow = { dst: number; eid: number; kind: string | null; statement: string | null; site: string | null; confidence: string | null; tier: string | null; basis: string | null; symptom: string | null; commit_hash: string | null; attention: string | null; symbol_eid: number | null; tests: string | null; tests_assert: string | null; contract: string | null };
  const constraintsByEid = new Map<number, ConstraintView[]>();
  for (const r of db
    .prepare(
      `SELECT r.dst, c.eid,
              (SELECT json_extract(value,'$') FROM element_fields WHERE eid=c.eid AND key='kind') kind,
              (SELECT json_extract(value,'$') FROM element_fields WHERE eid=c.eid AND key='statement') statement,
              (SELECT json_extract(value,'$') FROM element_fields WHERE eid=c.eid AND key='site') site,
              (SELECT json_extract(value,'$') FROM element_fields WHERE eid=c.eid AND key='confidence') confidence,
              (SELECT json_extract(value,'$') FROM element_fields WHERE eid=c.eid AND key='tier') tier,
              (SELECT json_extract(value,'$') FROM element_fields WHERE eid=c.eid AND key='basis') basis,
              (SELECT json_extract(value,'$') FROM element_fields WHERE eid=c.eid AND key='symptom') symptom,
              (SELECT json_extract(value,'$') FROM element_fields WHERE eid=c.eid AND key='commit') commit_hash,
              (SELECT json_extract(value,'$') FROM element_fields WHERE eid=c.eid AND key='attention') attention,
              (SELECT json_extract(value,'$') FROM element_fields WHERE eid=c.eid AND key='symbol_eid') symbol_eid,
              (SELECT json_extract(value,'$') FROM element_fields WHERE eid=c.eid AND key='tests') tests,
              (SELECT json_extract(value,'$') FROM element_fields WHERE eid=c.eid AND key='tests_assert') tests_assert,
              (SELECT json_extract(value,'$') FROM element_fields WHERE eid=c.eid AND key='contract') contract
       FROM relations r JOIN elements c ON c.eid = r.src AND c.type = 'constraint' AND c.state != 'missing'
       WHERE r.kind = 'references' AND c.deleted_at IS NULL`,
    )
    .all() as ConsRow[]) {
    if (!constraintsByEid.has(r.dst)) constraintsByEid.set(r.dst, []);
    constraintsByEid.get(r.dst)!.push({
      eid: r.eid,
      kind: r.kind ?? '',
      statement: r.statement ?? '',
      site: r.site ?? '',
      confidence: r.confidence ?? '',
      tier: r.tier ?? 'auto',
      ...(r.basis ? { basis: r.basis } : {}),
      ...(r.symptom ? { symptom: r.symptom } : {}),
      ...(r.commit_hash ? { commit: r.commit_hash } : {}),
      ...(r.attention ? { attention: r.attention } : {}),
      ...(r.symbol_eid ? { symEid: r.symbol_eid } : {}),
      ...(r.tests ? { tests: parseJson<string[]>(r.tests, []) } : {}),
      ...(r.tests_assert ? { testsAssert: parseJson<string[]>(r.tests_assert, []) } : {}),
      ...(r.contract === 'caller' || r.contract === 'callee' ? { contract: r.contract } : {}),
    });
  }
  // L1 事故约束永远排在自动建议之前（同一元素/同一路径都是）
  for (const arr of constraintsByEid.values()) {
    arr.sort((a, b) => (a.tier === 'bugfix' ? 0 : 1) - (b.tier === 'bugfix' ? 0 : 1) || a.eid - b.eid);
  }
  const selfConstraints = constraintsByEid.get(eid) ?? [];

  /**
   * 每个符号碰过哪些**值**：写了它（sinks）或读了它（reads）。
   * 这是「元素＋元素值」二级寻址的数据来源——用户 2026-10-23 提的聚焦维度落在它上面。
   */
  const writesByEid = new Map<number, string[]>();
  const readsByEid = new Map<number, string[]>();
  for (const r of db
    .prepare(`SELECT eid, key, value FROM element_fields WHERE key IN ('sinks','reads')`)
    .all() as Array<{ eid: number; key: string; value: string }>) {
    if (r.key === 'sinks') {
      const arr = parseJson<Array<{ kind?: string; target?: string }>>(r.value, []);
      writesByEid.set(
        r.eid,
        arr.map((x) => `${x.kind ?? '?'}:${x.target ?? '?'}`),
      );
    } else {
      readsByEid.set(r.eid, parseJson<string[]>(r.value, []));
    }
  }

  const rows = db
    .prepare(
      `SELECT e.eid, e.name flow_name,
              m.value mv, s.value sv, en.value ev, g.value gv, t.value tv, c.value cv
       FROM elements e
       JOIN element_fields m ON m.eid = e.eid AND m.key = 'members'
       LEFT JOIN element_fields s ON s.eid = e.eid AND s.key = 'sink'
       LEFT JOIN element_fields en ON en.eid = e.eid AND en.key = 'entries'
       LEFT JOIN element_fields g ON g.eid = e.eid AND g.key = 'state_group'
       LEFT JOIN element_fields t ON t.eid = e.eid AND t.key = 'truncated'
       LEFT JOIN element_fields c ON c.eid = e.eid AND c.key = 'certainty'
       WHERE e.deleted_at IS NULL AND e.ref LIKE '%:flow:%' AND e.state != 'missing'
       ORDER BY e.eid`,
    )
    .all() as Array<{
    eid: number;
    flow_name: string;
    mv: string;
    sv: string | null;
    ev: string | null;
    gv: string | null;
    tv: string | null;
    cv: string | null;
  }>;

  const hits: ChainHit[] = [];
  let focusDropped = 0;
  for (const r of rows) {
    const members = parseJson<ChainMember[]>(r.mv, []);
    const me = members.find((m) => (myKey && m.key === myKey) || m.eid === eid);
    if (!me) continue;
    const sink = parseJson<{ kind?: string; target?: string; at?: Array<{ key: string; line: number }> }>(r.sv, {});
    const entries = parseJson<string[]>(r.ev, []);
    // 兼容旧形状（string[]）：那条组没有赋值点信息，标成 host='' 由显示层处理
    const rawGroup = parseJson<unknown[]>(r.gv, []);
    const stateGroups: ChainHit['stateGroups'] = rawGroup.map((x) =>
      typeof x === 'string' ? { host: '', line: 0, flags: [x] } : (x as { host: string; line: number; flags: string[] }),
    );
    const annotated: ChainHit['annotated'] = [];
    const rest: ChainHit['rest'] = [];
    let selfDoc = '';
    for (const m of members) {
      if (!m.eid) continue;
      if ((myKey && m.key === myKey) || m.eid === eid) {
        selfDoc = docByEid.get(m.eid) ?? '';
        continue; // 自己既不是"沿途注释"也不是"其余成员"
      }
      const doc = docByEid.get(m.eid);
      if (doc) {
        annotated.push({
          key: m.key,
          name: m.name,
          file: m.file,
          line: m.line,
          depth: m.depth,
          doc: doc.length > DOC_CLIP ? `${doc.slice(0, DOC_CLIP)}…` : doc,
        });
      } else {
        rest.push({ name: m.name, file: m.file, line: m.line, depth: m.depth });
      }
    }
    annotated.sort((a, b) => a.depth - b.depth || b.line - a.line);
    const value =
      annotated.length * 3 + (entries.length ? 2 : 0) + (stateGroups.length ? 3 : 0) + (me.depth === 0 ? 1 : 0);
    const junk =
      members.length >= JUNK_BIG && annotated.length === 0 && entries.length === 0
        ? '大而空'
        : members.length <= JUNK_SHORT && annotated.length === 0 && entries.length === 0 && stateGroups.length === 0
          ? '短而空'
          : '';
    // 我的路径：沿 parent 回溯到终点宿主。可达集里那 20 多个别分支不进正文，只报个数（branches）
    const byKey = new Map(members.map((m) => [m.key, m]));
    const path: ChainHit['path'] = [];
    const pathValues: string[] = [];
    const wrote = new Set<string>();
    let cursor: ChainMember | undefined = me;
    let guard = 0;
    while (cursor && guard++ <= 10) {
      path.push({ name: cursor.name, file: cursor.file, line: cursor.line, depth: cursor.depth, via: cursor.via ?? null, eid: cursor.eid ?? null });
      if (cursor.eid) {
        for (const w of writesByEid.get(cursor.eid) ?? []) {
          wrote.add(w);
          pathValues.push(w);
        }
        for (const rd of readsByEid.get(cursor.eid) ?? []) {
          const asState = `state:${rd}`;
          if (!wrote.has(asState)) pathValues.push(`read:${rd}`);
          else pathValues.push(asState);
        }
      }
      cursor = cursor.parent ? byKey.get(cursor.parent) : undefined;
    }
    const uniqValues = [...new Set(pathValues)].sort();
    // 约束门：只收"这条路径上的点"挂着的约束（同终点其他分支上的不算——不在你这条路上）
    const consOnPath: ChainHit['constraints'] = [];
    const seenCons = new Set<number>();
    for (const p of path) {
      if (!p.eid) continue;
      for (const c of constraintsByEid.get(p.eid) ?? []) {
        if (seenCons.has(c.eid)) continue;
        seenCons.add(c.eid);
        consOnPath.push({ ...c, at: p.name + '@' + c.site });
      }
    }
    consOnPath.sort((a, b) => (a.tier === 'bugfix' ? 0 : 1) - (b.tier === 'bugfix' ? 0 : 1) || a.eid - b.eid);
    const focusLc = focus.trim().toLowerCase();
    if (focusLc) {
      const onFocus =
        `${sink.kind}:${sink.target}`.toLowerCase().includes(focusLc) ||
        uniqValues.some((v) => v.toLowerCase().includes(focusLc));
      if (!onFocus) {
        focusDropped++;
        continue;
      }
    }
    hits.push({
      flowEid: r.eid,
      flowName: r.flow_name,
      sinkKind: sink.kind ?? '?',
      target: sink.target ?? '?',
      members: members.length,
      myDepth: me.depth,
      myLine: myLoc?.start_line ?? me.line,
      sinkAt: sink.at ?? [],
      entries,
      stateGroups,
      truncated: parseJson<boolean>(r.tv, false),
      selfDoc,
      annotated,
      rest,
      constraints: consOnPath,
      path,
      pathValues: uniqValues,
      branches: Math.max(0, members.length - path.length),
      value,
      junk,
    });
  }

  // 排序按**价值**不按长度（实测最有价值的链只有 2 个点）；无货的交给闸折叠
  const usable = hits
    .filter((h) => !h.junk)
    .sort((a, b) => b.value - a.value || a.myDepth - b.myDepth || a.members - b.members);
  const junkHits = hits.filter((h) => h.junk);
  const keep = Math.max(1, Math.min(20, max));

  // ---- P1：现行状态 + 依赖者 + 同目标（只算本次要显示的约束，别扫全库） ----
  const shownCons: ConstraintView[] = [...selfConstraints, ...hits.flatMap((h) => h.constraints)];
  if (shownCons.length) {
    const uniq = [...new Map(shownCons.map((c) => [c.eid, c])).values()];
    const checks = checkConstraints(
      db,
      uniq.map((c) => c.eid),
    );
    const callsBySym = new Map<number, number>();
    for (const r of db
      .prepare("SELECT dst, COUNT(*) n FROM relations WHERE kind = 'calls' GROUP BY dst")
      .all() as Array<{ dst: number; n: number }>) {
      callsBySym.set(r.dst, r.n);
    }
    for (const c of uniq) {
      const chk = checks.get(c.eid);
      c.state = chk?.state ?? 'unknown';
      if (chk?.note) c.note = chk.note;
      c.callers = c.symEid ? (callsBySym.get(c.symEid) ?? 0) : 0;
      // P2 意图：规则长在你改的点上＝own（改它=改规则，属正常）；别处的＝neighbor（别顺手破坏）
      c.scope = c.symEid === eid ? 'own' : 'neighbor';
    }
  }

  // 同目标：与这个点写同一张表/同一个 storage key 的**其他**约束（改一处要想另一处）
  const sameTarget: Array<{ target: string; eids: number[] }> = [];
  const selfSinksField = db
    .prepare("SELECT json_extract(value,'$') v FROM element_fields WHERE eid = ? AND key = 'sinks'")
    .get(eid) as { v: string | null } | undefined;
  const selfSinks = new Set(
    parseJson<Array<{ kind?: string; target?: string }>>(selfSinksField?.v ?? '[]', []).map((s) => `${s.kind ?? '?'}:${s.target ?? '?'}`),
  );
  if (selfSinks.size) {
    const ownConstraintEids = new Set(selfConstraints.map((c) => c.eid));
    const allCons = db
      .prepare(
        `SELECT c.eid, (SELECT json_extract(value,'$') FROM element_fields WHERE eid=c.eid AND key='symbol_eid') sym
         FROM elements c WHERE c.type = 'constraint' AND c.state != 'missing' AND c.deleted_at IS NULL`,
      )
      .all() as Array<{ eid: number; sym: number | null }>;
    const sinksOf = new Map<number, Set<string>>();
    const byTarget = new Map<string, number[]>();
    for (const c of allCons) {
      if (!c.sym || ownConstraintEids.has(c.eid)) continue;
      let ss = sinksOf.get(c.sym);
      if (!ss) {
        const f = db.prepare("SELECT json_extract(value,'$') v FROM element_fields WHERE eid = ? AND key = 'sinks'").get(c.sym) as
          | { v: string | null }
          | undefined;
        ss = new Set(
          parseJson<Array<{ kind?: string; target?: string }>>(f?.v ?? '[]', []).map((s) => `${s.kind ?? '?'}:${s.target ?? '?'}`),
        );
        sinksOf.set(c.sym, ss);
      }
      for (const t of selfSinks) {
        if (!ss.has(t)) continue;
        if (!byTarget.has(t)) byTarget.set(t, []);
        const arr = byTarget.get(t)!;
        if (arr.length < 4) arr.push(c.eid);
      }
    }
    for (const [target, eids] of [...byTarget.entries()].slice(0, 2)) sameTarget.push({ target, eids });
  }

  return {
    hits: all ? [...usable, ...junkHits] : usable.slice(0, keep),
    hidden: all ? 0 : junkHits.length + focusDropped,
    hiddenSample: [
      ...junkHits.slice(0, 3).map((h) => `${h.sinkKind}:${h.target}(${h.members}点·${h.junk})`),
      ...(focusDropped ? [`另 ${focusDropped} 条不碰这个值`] : []),
    ],
    selfConstraints,
    sameTarget,
    assumptions: assumptionsOf(db, eid),
    contractChecks: checkCallerContracts(db, eid),
  };
}

export function renderChains(
  self: { eid: number; name: string },
  rep: ChainReport,
  budget: number = 1600,
): string {
  const out: string[] = [];
  const hits = rep.hits;
  const selfCons = rep.selfConstraints ?? [];
  const pushSelfCons = (): void => {
    if (!selfCons.length) return;
    const l1 = selfCons.filter((c) => c.tier === 'bugfix');
    const l2 = selfCons.filter((c) => c.tier !== 'bugfix');
    // L1 是真实事故：先给，且给"症状/提交/注意范围"；它是提醒，不是判你对错
    if (l1.length) {
      out.push(`事故约束 ${l1.length}（最高级；来自真实 bug，改这里前先看）：`);
      for (const c of l1.slice(0, 3)) {
        const meta = [c.confidence, c.commit ? `←${c.commit}` : ''].filter(Boolean).join('·');
        out.push(`  ⚠ L1 ${c.kind} ${c.statement} @ ${c.site}${meta ? ` [${meta}]` : ''}`);
        const detail = [c.symptom ? `症状：${c.symptom}` : '', c.attention ? `注意：${c.attention}` : ''].filter(Boolean).join('｜');
        if (detail) out.push(`     ${detail.slice(0, 220)}`);
      }
      if (l1.length > 3) out.push(`  …另 ${l1.length - 3} 条事故约束`);
    }
    if (!l2.length) return;
    // A 的规则＝A 对外提供的保证：改 A 本身不算错，重点是"这些保证会变，谁在靠它"
    out.push(`这点对外提供的保证 ${l2.length}（自动建议，二级；改这里会让它们变——不判你对错）：`);
    for (const c of l2.slice(0, 4)) {
      const changed = c.state === 'changed' ? '实现已变' : c.state === 'stale' ? '形态已消失' : '';
      const testTag = c.tests?.length
        ? `测试${c.tests.length}${c.testsAssert?.length ? `·断言${c.testsAssert.length}` : ''}`
        : '';
      const contractTag = c.contract === 'caller' ? '契约·要求调用方' : c.contract === 'callee' ? '契约·对外承诺' : '';
      const extra = [contractTag, c.callers ? `依赖${c.callers}` : '', testTag].filter(Boolean).join('·');
      out.push(
        `  ${c.basis === 'infer' ? '推断·' : ''}${c.kind} ${c.statement} @ ${c.site} [${c.confidence}${changed ? `·${changed}` : ''}]${extra ? ` ${extra}` : ''}`,
      );
    }
    if (l2.length > 4) out.push(`  …另 ${l2.length - 4} 条`);
  };
  /** P2：谁在按 A 的旧保证写——这才是"改 A 把 B 改坏"的风险点（推断） */
  const pushDependents = (): void => {
    const a = rep.assumptions ?? { provided: [], dependents: [] };
    if (!a.dependents.length) return;
    out.push(`可能在依赖这些保证（推断，改前核对）${a.dependents.length}：`);
    for (const d of a.dependents.slice(0, 4)) {
      const loc = d.onFile ? ` @ ${d.onFile}${d.at ? ':' + d.at : d.onLine ? ':' + d.onLine : ''}` : '';
      const strength = d.strength === 'strong' ? '（强：真在这么用）' : d.strength === 'medium' ? '（中：文档契约）' : '（弱：仅注释/同类规则）';
      out.push(`  - ${d.onName}${loc}：${d.why} → 若 ${d.kind} 保证变了，这里可能跟着错${strength}`);
    }
    if (a.dependents.length > 4) out.push(`  …另 ${a.dependents.length - 4} 个调用方`);
  };
  /** P4：逐个调用点核对实参——只有"满足/不满足/无法判定"三档，判不出就说判不出 */
  const pushContractChecks = (): void => {
    const cs = rep.contractChecks ?? [];
    if (!cs.length) return;
    const label: Record<CallerCheck['verdict'], string> = { satisfied: '满足', violated: '不满足', unknown: '无法判定' };
    out.push(`契约核验（调用方是否满足）${cs.length}：`);
    for (const c of cs.slice(0, 4)) {
      const loc = c.onFile ? ` @ ${c.onFile}:${c.at}` : ` @ 第 ${c.at} 行`;
      // P5：不满足/无法判定 → 看这个调用方有没有断言级测试；有就"跑测试能证实/证伪"
      let cov = '';
      if (c.verdict !== 'satisfied') {
        const assertAt = c.coverage?.asserted?.[0];
        cov = assertAt
          ? `；测试 ${assertAt}（断言级）→ 跑测试可证实/证伪`
          : c.coverage?.tests?.length
            ? `；测试 ${c.coverage.tests[0]} 只引用未断言 → 只能人工确认`
            : '；无测试覆盖 → 只能人工确认';
      }
      out.push(`  ${c.onName}${loc}：${label[c.verdict]}（${c.why}${cov}）`);
    }
    if (cs.length > 4) out.push(`  …另 ${cs.length - 4} 个调用点`);
  };
  const pushSameTarget = (): void => {
    const st = rep.sameTarget ?? [];
    if (!st.length) return;
    out.push(`同目标（与这点写同一处的其他约束）：${st.map((x) => `${x.target} 另有 ${x.eids.length} 条（${x.eids.map((e) => `E-${e}`).join('/')}）`).join('；')}`);
  };
  if (!hits.length) {
    out.push(`chains E-${self.eid} ${self.name} · ${rep.hidden ? '0 条有货的链' : '0 条链'}`);
    pushSelfCons();
    pushDependents();
    pushContractChecks();
    pushSameTarget();
    if (rep.hidden) {
      out.push(`（它落在 ${rep.hidden} 条链上，但都被价值闸折叠：无注释、无入口、无互斥组 ⇒ 看了也不改变动作。样本：${rep.hiddenSample.join('、')}）`);
      out.push('next 要原文照给（例如人肉复核这些链到底该不该留），加 all=1 重新调用');
    } else {
      out.push('（该点不在任何「终点→反向可达」的链上：可能它不通向写动作，也可能 calls/triggers 还没连到它）');
    }
    return out.join('\n').slice(0, budget);
  }
  out.push(
    `chains E-${self.eid} ${self.name} —— 命中 ${hits.length + rep.hidden} 条链，其中 ${hits.length} 条有货（终点驱动反向可达，按价值排序${rep.hidden ? `；${rep.hidden} 条无货已折叠` : ''}）`,
  );
  pushSelfCons();
  pushDependents();
  pushContractChecks();
  pushSameTarget();
  const mine = hits[0]?.selfDoc ?? '';
  if (mine) out.push(`我自己身上的注释：「${mine.replace(/\n/g, ' ')}」`);
  for (const [i, h] of hits.entries()) {
    out.push('');
    const chain = h.path.map((p) => p.name).join(' → ');
    out.push(
      `〔${i + 1}〕${h.sinkKind}:${h.target}  E-${h.flowEid}｜我的路径 ${h.path.length} 点：${chain}${
        h.branches ? `｜同终点另有 ${h.branches} 个分支点未展开` : ''
      }${h.truncated ? '｜已截断' : ''}`,
    );
    if (h.pathValues.length) out.push(`   这条路径碰的值：${h.pathValues.slice(0, 6).join(' , ')}`);
    if (h.constraints.length) {
      const cs = h.constraints.slice(0, 3);
      const fmt = (c: (typeof cs)[number]): string => {
        const tag = c.state === 'stale' ? '形态消失' : c.state === 'changed' ? '实现已变' : '';
        const alarm = c.scope === 'neighbor' && !!tag;
        const tier = c.tier === 'bugfix' ? 'L1·事故 ' : '';
        return `${alarm ? '⚠ ' : ''}${tier}${c.kind}「${c.statement.replace(/^[^：]*：/, '').slice(0, 60)}」@${c.at}${
          tag ? `（${tag}${c.scope === 'own' ? '·你在改的点' : ''}）` : ''
        }`;
      };
      out.push(
        `   约束门 ${h.constraints.length}：` +
          cs.map(fmt).join('；') +
          (h.constraints.length > cs.length ? `；另 ${h.constraints.length - cs.length} 条` : ''),
      );
    }
    if (h.entries.length) out.push(`   入口：${h.entries.slice(0, 3).join('、')}`);
    for (const g of h.stateGroups) {
      const who = g.host ? `${g.host.split('#').pop()}@${g.line}` : g.line ? `@${g.line}` : '（旧数据无赋值点）';
      out.push(`   互斥组 ${who}：${g.flags.join(' / ')}`);
    }
    // 同一符号内多处写同一终点会产生重复落点行；先按 `key@line` 去重再显示（省上下文，别让 AI 读三遍同一行）
    const at = [...new Set(h.sinkAt.map((x) => `${x.key}@${x.line}`))].slice(0, 3).join('、');
    if (at) out.push(`   终点落点：${at}`);
    // 注释分两拨：**路径上的**才是要你看的；同终点其他分支上的只给一行计数（可达集不该占正文）
    const onPath = new Set(h.path.map((p) => `${p.file}#${p.name}`));
    const near = h.annotated.filter((a) => onPath.has(a.key));
    const far = h.annotated.filter((a) => !onPath.has(a.key));
    for (const a of near.slice(0, MAX_ANNOTATED)) {
      out.push(`   ├ 路径上的注释 ${a.name} @ ${a.file}:${a.line}「${a.doc.replace(/\n/g, ' ')}」`);
    }
    if (near.length > MAX_ANNOTATED) out.push(`   └ 路径上另有 ${near.length - MAX_ANNOTATED} 条注释`);
    if (far.length) {
      out.push(`   （同终点其他分支还有 ${h.branches} 个点、其中 ${far.length} 处有注释：${far.slice(0, 3).map((a) => a.name).join('、')}——不在你这条路上）`);
    }
  }
  out.push('');
  out.push('next 链与沿途注释是确定事实（EXTRACTED）；「它与你要改的东西有关」是提示（INFERRED）——只列范围，不替你决定');
  return out.join('\n').slice(0, budget);
}
