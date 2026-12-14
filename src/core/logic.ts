/**
 * 逻辑变更账本（step1）：**plan 进得来、界面读得出**。
 *
 * 分工（docs/设计-逻辑变更diff与范围闸.md）：
 *   - 本文件只管「声明」：要动什么 / 不动什么 / 预期变什么。全部确定性写入，不调模型。
 *   - hunk→单元、三态判定、越界减法在 step2（`logic diff`），不在这里。
 *
 * 为什么声明要单独一层：越界是「实测单元 − 声明单元」的集合减法，
 * 没有改前的声明，事后只能报丧、不能判责。
 */

import type { SqliteDatabase } from '../store/sqlite.js';
import { appendEvent, nowIso } from '../store/db.js';
import { createHash, randomUUID } from 'node:crypto';

export const PLAN_STATUSES = ['draft', 'confirmed', 'applied', 'verified', 'abandoned'] as const;
export type PlanStatus = (typeof PLAN_STATUSES)[number];

export type LogicResult<T> = { ok: true; data: T } | { ok: false; reason: string; hint: string };

/** 一条故事：一次提交里的一条独立逻辑。10 条逻辑＝10 条故事，各自核对 */
export interface StoryInput {
  key?: string;
  title: string;
  intent?: string;
  /** 这条逻辑的 before→after，一句话 */
  claim?: string;
  /** v16：改前行为（一句人话） */
  before?: string;
  /** v16：改后行为（一句人话） */
  after?: string;
  /** v16：行范围 `path#符号` 或 `path:L起-止`；同一文件的不同行＝不同逻辑 */
  spans?: string[];
  touch: string[];
  notTouch?: string[];
}

/** 单元级断言：把「声明」写到 path#符号:槽位，页面三方对照里那一列才有东西 */
export interface ClaimInput {
  story?: string;
  path: string;
  unit?: string | null;
  slot?: string | null;
  text: string;
}

export interface Story {
  key: string;
  title: string;
  intent: string | null;
  claim: string | null;
  /** v16：改前 / 改后各一句；spans 是文件+行（或符号）范围 */
  before: string | null;
  after: string | null;
  spans: string[];
  touch: string[];
  notTouch: string[];
}

export interface Claim {
  story: string | null;
  path: string;
  unit: string | null;
  slot: string | null;
  text: string;
}

export interface PlanInput {
  intent: string;
  summary?: string;
  /** 声明要动的：模块名（`src/core`）、文件（`src/cli.ts`）、符号（`src/cli.ts#main`） */
  touch: string[];
  /** 声明不动的：同上写法。越界判定的主要依据 */
  notTouch?: string[];
  planBefore?: string;
  planAfter?: string;
  baseCommit?: string;
  source?: 'agent' | 'human';
  /** v9：一次提交可拆成多条故事（10+ 逻辑结构就靠这个） */
  stories?: StoryInput[];
  claims?: ClaimInput[];
  /** v11：提交时补记——代码已写完，纸面是照对话补的（不是照代码倒推，所以仍算声明） */
  late?: boolean;
  /** v12：用户原话（逐字）＋ 核对结论。不进 frozen_hash */
  quote?: string;
  quoteNote?: string;
  /** v14：从原话里提炼的「本次改代码意图」。原话仍留在 quote，两者并存 */
  intentAi?: string;
  /** v14：本次用的 AI 模型（具体版本）与思考深度，供团队复盘 */
  aiModel?: string;
  aiEffort?: string;
  /** v15：壳身份（agent 不一样，探测代码不一样）＋ 模型键/思考原值/来源 */
  aiAgent?: string;
  aiAgentKey?: string;
  aiAgentVersion?: string;
  aiModelKey?: string;
  aiEffortRaw?: string;
  aiSource?: string;
}

export interface DeclaredUnit {
  name: string;
  kind: 'module' | 'file' | 'symbol' | 'unresolved';
  eids: number[];
  /** 该声明能展开成多少个逻辑单元（符号数） */
  units: number;
}

export interface ChangeUnitRow {
  eid: number | null;
  path: string;
  unit: string | null;
  kind: string;
  beforeHash: string | null;
  afterHash: string | null;
  linesAdded: number;
  linesRemoved: number;
  outOfScope: boolean;
  why: string | null;
  evidence: string | null;
}

export interface ChangeRow {
  id: number;
  /** v13：这条账属于哪个项目。老账回填为 dsh-CodeMap-MCP；null＝还没归户 */
  projectId: number | null;
  at: string;
  source: string | null;
  intent: string | null;
  summary: string | null;
  status: PlanStatus | null;
  /** false＝老账（v7 之前记的 57 条）：界面上必须显示「未声明」，不能显示「无越界」 */
  hasPlan: boolean;
  declaredTouch: string[];
  declaredNotTouch: string[];
  planBefore: string | null;
  planAfter: string | null;
  baseCommit: string | null;
  /** 实测覆盖到的 commit（空＝只测过工作区） */
  commitSha: string | null;
  outOfScope: number[];
  scopeStat: Record<string, number | string> | null;
  /** 实测单元数（列表用：不带明细也要能报"实测 n · 越界 m"） */
  unitCount: number;
  oosCount: number;
  elements: Array<{ eid: number; name: string | null; type: string | null }>;
  units: ChangeUnitRow[];
  /** 声明逐条解析到库里的结果（未命中的要显出来，别假装对上了） */
  resolvedTouch: DeclaredUnit[];
  resolvedNotTouch: DeclaredUnit[];
  /** v9：纸面。故事拆开写，人确认后冻结 */
  stories: Story[];
  claims: Claim[];
  confirmedAt: string | null;
  frozenHash: string | null;
  /** 纸面是否还和冻结时一致。null＝没冻结过（无从判） */
  frozenIntact: boolean | null;
  /** v10：追认单。事后补的实测——没有声明，不能当验收，越界也不判 */
  retro: boolean;
  /** v11：提交时补记。纸面晚于代码、但照对话写（有声明；和 retro 的区别就在这） */
  late: boolean;
  /** v12：用户原话（逐字）与核对结论；旧账为空 */
  quote: string | null;
  quoteNote: string | null;
  /** v14：跨机稳定身份 + AI 提炼的需求 + 模型/思考深度 */
  uid: string;
  intentAi: string;
  aiModel: string;
  aiEffort: string;
  /** v15：壳名/key/版本 + 模型键 + 思考原值 + 探测来源 */
  aiAgent: string;
  aiAgentKey: string;
  aiAgentVersion: string;
  aiModelKey: string;
  aiEffortRaw: string;
  aiSource: string;
}

interface RawRow {
  id: number;
  project_id: number | null;
  at: string;
  source: string | null;
  intent: string | null;
  summary: string | null;
  status: string | null;
  declared_touch: string | null;
  declared_not_touch: string | null;
  plan_before: string | null;
  plan_after: string | null;
  base_commit: string | null;
  /** 实测落到哪个 commit（`logic diff --apply` 且 head 是 sha 时才有） */
  commit_sha: string | null;
  out_of_scope: string | null;
  scope_stat: string | null;
  elements: string | null;
  confirmed_at: string | null;
  frozen_hash: string | null;
  retro: number | null;
  late: number | null;
  quote: string | null;
  quote_note: string | null;
  uid: string | null;
  intent_ai: string | null;
  ai_model: string | null;
  ai_effort: string | null;
  ai_agent: string | null;
  ai_agent_key: string | null;
  ai_agent_version: string | null;
  ai_model_key: string | null;
  ai_effort_raw: string | null;
  ai_source: string | null;
}

const SELECT_COLS = `id, project_id, at, source, intent, summary, status, declared_touch, declared_not_touch,
  plan_before, plan_after, base_commit, commit_sha, out_of_scope, scope_stat, elements,
  confirmed_at, frozen_hash, retro, late, quote, quote_note, uid, intent_ai, ai_model, ai_effort,
  ai_agent, ai_agent_key, ai_agent_version, ai_model_key, ai_effort_raw, ai_source`;

function parseList(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const p: unknown = JSON.parse(raw);
    return Array.isArray(p) ? p.map((x) => String(x)).filter((s) => s.trim()) : [];
  } catch {
    return [];
  }
}

function parseNums(raw: string | null): number[] {
  if (!raw) return [];
  try {
    const p: unknown = JSON.parse(raw);
    return Array.isArray(p) ? p.map((x) => Number(x)).filter((n) => Number.isFinite(n)) : [];
  } catch {
    return [];
  }
}

function parseStat(raw: string | null): Record<string, number | string> | null {
  if (!raw) return null;
  try {
    const p: unknown = JSON.parse(raw);
    if (!p || typeof p !== 'object' || Array.isArray(p)) return null;
    const out: Record<string, number | string> = {};
    // 数字与字符串都留：base/head 是字符串，界面上要靠 base 去取"原来"的六槽位
    for (const [k, v] of Object.entries(p as Record<string, unknown>)) {
      if (typeof v === 'number' || typeof v === 'string') out[k] = v;
    }
    return out;
  } catch {
    return null;
  }
}

/** 声明 → 库里能落到哪些单元。`#` 分隔文件与符号名；不带 `#` 先当模块名、再当文件路径。 */
export function resolveDeclared(db: SqliteDatabase, names: string[]): DeclaredUnit[] {
  const moduleEids = db.prepare("SELECT eid FROM elements WHERE type = 'code_module' AND name = ? AND deleted_at IS NULL");
  const moduleUnits = db.prepare('SELECT COUNT(*) c FROM code_locations WHERE module_eid = ?');
  const pathUnits = db.prepare('SELECT COUNT(*) c FROM code_locations WHERE path = ?');
  const symEid = db.prepare(
    `SELECT cl.eid FROM code_locations cl JOIN elements e ON e.eid = cl.eid
     WHERE cl.path = ? AND e.name = ? AND e.deleted_at IS NULL LIMIT 20`,
  );

  return names.map((raw) => {
    const name = raw.trim();
    if (name.includes('#')) {
      const [p, s] = name.split('#', 2);
      const rows = p && s ? (symEid.all(p, s) as Array<{ eid: number }>) : [];
      const eids = rows.map((r) => Number(r.eid));
      return { name, kind: eids.length ? ('symbol' as const) : ('unresolved' as const), eids, units: eids.length };
    }
    const mods = moduleEids.all(name) as Array<{ eid: number }>;
    if (mods.length) {
      const eids = mods.map((r) => Number(r.eid));
      let units = 0;
      for (const eid of eids) units += Number((moduleUnits.get(eid) as { c: number } | undefined)?.c ?? 0);
      return { name, kind: 'module' as const, eids, units };
    }
    const f = pathUnits.get(name) as { c: number } | undefined;
    if (f && Number(f.c) > 0) return { name, kind: 'file' as const, eids: [], units: Number(f.c) };
    return { name, kind: 'unresolved' as const, eids: [], units: 0 };
  });
}

/** 开一张变更单（改前写）。返回 change id，界面上就是 C-<id>。 */
export function createPlan(db: SqliteDatabase, input: PlanInput, projectId?: number | null): LogicResult<{ id: number; at: string; resolvedTouch: DeclaredUnit[] }> {
  const intent = input.intent?.trim();
  if (!intent) return { ok: false, reason: 'missing_intent', hint: '给 --intent（这次改动的用户意图，一句话）。' };

  const summary = input.summary?.trim() ?? null;
  const stories = normalizeStories(input.stories ?? []);
  if (stories.error) return { ok: false, reason: 'bad_story', hint: stories.error };

  // 故事存在时，"要动/不动"由故事并起来——10 条故事不该逼人再手写一遍总清单。
  // 不并的话，故事里写的 notTouch 在整单口径（scopeReport 用的 declared_not_touch）里根本看不见，
  // "撞了不动清单"就永远报不出来。
  const mergedTouch = [...(input.touch ?? [])];
  const mergedNot = [...(input.notTouch ?? [])];
  for (const s of stories.list) {
    mergedTouch.push(...s.touch);
    mergedNot.push(...(s.notTouch ?? []));
  }
  const touch = [...new Set(mergedTouch.map((s) => s.trim()).filter(Boolean))];
  const notTouch = [...new Set(mergedNot.map((s) => s.trim()).filter(Boolean))];

  const hasStoryClaim = stories.list.some((s) => (s.claim ?? '').trim());
  if (!touch.length && !hasStoryClaim) {
    return {
      ok: false,
      reason: 'missing_touch',
      hint: '至少写一条 --touch（要动的模块/文件/符号，如 src/core 或 src/cli.ts#main），或在故事里写 touch。没有"要动"就没有声明，越界无从判。',
    };
  }

  const at = nowIso();
  // uid 在开单时生成：外发身份从第一刻就有，别等导出时再补（补出来的每次都不一样）
  const uid = randomUUID();
  const r = db
    .prepare(
      `INSERT INTO changes (at, source, intent, summary, elements, status, declared_touch, declared_not_touch,
                            plan_before, plan_after, base_commit, late, quote, quote_note, project_id,
                            uid, intent_ai, ai_model, ai_effort,
                            ai_agent, ai_agent_key, ai_agent_version, ai_model_key, ai_effort_raw, ai_source)
       VALUES (?, ?, ?, ?, '[]', 'draft', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      at,
      input.source ?? 'agent',
      intent,
      summary,
      JSON.stringify(touch),
      JSON.stringify(notTouch),
      input.planBefore?.trim() ?? null,
      input.planAfter?.trim() ?? null,
      input.baseCommit?.trim() ?? null,
      input.late ? 1 : 0,
      input.quote?.trim() || null,
      input.quoteNote?.trim() || null,
      projectId == null ? null : Number(projectId),
      uid,
      input.intentAi?.trim() || null,
      input.aiModel?.trim() || null,
      input.aiEffort?.trim() || null,
      input.aiAgent?.trim() || null,
      input.aiAgentKey?.trim() || null,
      input.aiAgentVersion?.trim() || null,
      input.aiModelKey?.trim() || null,
      input.aiEffortRaw?.trim() || null,
      input.aiSource?.trim() || null,
    );
  const id = Number(r.lastInsertRowid);

  const insStory = db.prepare(
    'INSERT INTO change_stories (change_id, key, title, intent, claim, before, after, spans, touch, not_touch, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  );
  const keys = new Set<string>();
  for (const [i, s] of stories.list.entries()) {
    const key = (s.key ?? '').trim() || String.fromCharCode(65 + i); // A/B/C…
    if (keys.has(key)) return { ok: false, reason: 'dup_story_key', hint: `故事 key「${key}」重复了；一条故事一个 key。` };
    keys.add(key);
    insStory.run(
      id,
      key,
      s.title.trim(),
      s.intent?.trim() || null,
      s.claim?.trim() || null,
      s.before?.trim() || null,
      s.after?.trim() || null,
      JSON.stringify(s.spans ?? []),
      JSON.stringify(s.touch),
      JSON.stringify(s.notTouch ?? []),
      at,
    );
  }

  const claims = normalizeClaims(input.claims ?? []);
  if (claims.error) return { ok: false, reason: 'bad_claim', hint: claims.error };
  const insClaim = db.prepare('INSERT INTO change_claims (change_id, story, path, unit, slot, text, at) VALUES (?, ?, ?, ?, ?, ?, ?)');
  for (const c of claims.list) insClaim.run(id, c.story?.trim() || null, c.path, c.unit ?? null, c.slot ?? null, c.text, at);

  const resolvedTouch = resolveDeclared(db, touch);
  appendEvent(db, 'logic.plan', { id, intent, touch, notTouch, stories: stories.list.length, claims: claims.list.length, base: input.baseCommit ?? null });
  return { ok: true, data: { id, at, resolvedTouch } };
}

interface Normalized<T> {
  list: T[];
  error?: string;
}

/**
 * 列表上的"实测 n · 越界 m"只算代码：`.md`/`.json` 不是逻辑单元，混进数字里
 * 会让人以为"改得多"，也会把"越界"报大（老账把 md 也标成越界过）。
 */
const CODE_EXT_SQL = ['ts', 'tsx', 'mts', 'cts', 'js', 'jsx', 'mjs', 'cjs', 'py', 'html', 'htm']
  .map((x) => `lower(path) LIKE '%.${x}'`)
  .join(' OR ');

function codeUnitCount(db: SqliteDatabase, id: number): number | null {
  const r = db.prepare(`SELECT COUNT(*) n FROM change_units WHERE change_id = ? AND (${CODE_EXT_SQL})`).get(id) as
    | { n: number }
    | undefined;
  return r ? Number(r.n) : null;
}

function codeOosCount(db: SqliteDatabase, id: number): number | null {
  const r = db
    .prepare(`SELECT COUNT(*) n FROM change_units WHERE change_id = ? AND out_of_scope = 1 AND (${CODE_EXT_SQL})`)
    .get(id) as { n: number } | undefined;
  return r ? Number(r.n) : null;
}

function normalizeStories(raw: StoryInput[]): Normalized<StoryInput> {  const list: StoryInput[] = [];
  for (const [i, s] of raw.entries()) {
    const title = (s.title ?? '').trim();
    if (!title) return { list: [], error: `第 ${i + 1} 条故事没有标题（title 必填，一句话说清这条逻辑）。` };
    const touch = (s.touch ?? []).map((x) => String(x).trim()).filter(Boolean);
    if (!touch.length) return { list: [], error: `故事「${title}」没有 touch（这条逻辑要动哪些文件/符号）。` };
    list.push({ ...s, title, touch, notTouch: (s.notTouch ?? []).map((x) => String(x).trim()).filter(Boolean) });
  }
  return { list };
}

function normalizeClaims(raw: ClaimInput[]): Normalized<Claim> {
  const list: Claim[] = [];
  for (const [i, c] of raw.entries()) {
    const path = (c.path ?? '').trim();
    const text = (c.text ?? '').trim();
    if (!path) return { list: [], error: `第 ${i + 1} 条断言没有 path。` };
    if (!text) return { list: [], error: `第 ${i + 1} 条断言（${path}）没有 text。` };
    list.push({ story: c.story ?? null, path, unit: c.unit ?? null, slot: c.slot ?? null, text });
  }
  return { list };
}

export function getStories(db: SqliteDatabase, changeId: number): Story[] {
  const rows = db
    .prepare('SELECT key, title, intent, claim, before, after, spans, touch, not_touch FROM change_stories WHERE change_id = ? ORDER BY key')
    .all(changeId) as Array<{
    key: string;
    title: string;
    intent: string | null;
    claim: string | null;
    before: string | null;
    after: string | null;
    spans: string | null;
    touch: string;
    not_touch: string | null;
  }>;
  return rows.map((r) => ({
    key: r.key,
    title: r.title,
    intent: r.intent,
    claim: r.claim,
    before: r.before,
    after: r.after,
    spans: parseList(r.spans),
    touch: parseList(r.touch),
    notTouch: parseList(r.not_touch),
  }));
}

export function getClaims(db: SqliteDatabase, changeId: number): Claim[] {
  const rows = db
    .prepare('SELECT story, path, unit, slot, text FROM change_claims WHERE change_id = ? ORDER BY id')
    .all(changeId) as Array<{ story: string | null; path: string; unit: string | null; slot: string | null; text: string }>;
  return rows.map((r) => ({ story: r.story, path: r.path, unit: r.unit, slot: r.slot, text: r.text }));
}

/**
 * 纸面的规范形式。**只由库里的行算**，不由入参算——
 * 这样"冻结时"和"事后校验"用的是同一个函数，改一个字哈希就对不上。
 */
function canonicalPaper(c: {
  intent: string | null;
  planBefore: string | null;
  planAfter: string | null;
  stories: Story[];
  claims: Claim[];
}): string {
  // before/after/spans 是 v16 才有的：老故事三者全空时，规范形式保持原样，
  // 否则所有老账的 frozen_hash 都会变（会被误判成"纸面被改过"）。
  const hasSplit = c.stories.some((x) => x.before || x.after || x.spans.length);
  const s = c.stories.map((x) => [
    x.key,
    x.title,
    x.intent ?? '',
    x.claim ?? '',
    [...x.touch].sort(),
    [...x.notTouch].sort(),
    ...(hasSplit ? [x.before ?? '', x.after ?? '', [...x.spans].sort()] : []),
  ]);
  // delta 是「这条单元的逻辑原来是什么、现在是什么」的人话，用于阅读与补写；
  // 它不是冻结断言：不进哈希，才能在事后把话补上（补写会标注）。
  const cl = c.claims.filter((x) => (x.slot ?? '') !== 'delta').map((x) => [x.story ?? '', x.path, x.unit ?? '', x.slot ?? '', x.text]);
  return JSON.stringify({ intent: c.intent ?? '', before: c.planBefore ?? '', after: c.planAfter ?? '', stories: s, claims: cl });
}

export function paperHash(c: {
  intent: string | null;
  planBefore: string | null;
  planAfter: string | null;
  stories: Story[];
  claims: Claim[];
}): string {
  return createHash('sha1').update(canonicalPaper(c)).digest('hex').slice(0, 16);
}

/**
 * 预算闸：一次提交塞太多独立逻辑，人审不动、AI 也容易连累。
 * 注意**不按单元数算**——声明一个文件就等于声明它下面全部单元（本项目 18–20 个），
 * 拿它当"范围大"会每个正常改动都报警。这里只数故事条数和声明条目数；单元数留到实测时（真有数了）再报。
 */
export const BUDGET = { stories: 3, decls: 6 };

/**
 * 人点头：把纸面冻结。冻结后不许再改（要改就新开一张），否则声明永远能事后圆回来。
 * 顺带给出预算闸提醒——提醒不挡确认，挡了会逼人绕过去。
 */
export function confirmPlan(
  db: SqliteDatabase,
  id: number,
  who = 'human',
): LogicResult<{ id: number; at: string; frozenHash: string; stories: Story[]; claims: Claim[]; warnings: string[] }> {
  const raw = db
    .prepare('SELECT status, confirmed_at, intent, plan_before, plan_after, declared_touch, quote, intent_ai FROM changes WHERE id = ?')
    .get(id) as
    | {
        status: string | null;
        confirmed_at: string | null;
        intent: string | null;
        plan_before: string | null;
        plan_after: string | null;
        declared_touch: string | null;
        quote: string | null;
        intent_ai: string | null;
      }
    | undefined;
  if (!raw) return { ok: false, reason: 'not_found', hint: `没有 C-${id}。` };
  if (raw.confirmed_at) {
    return { ok: false, reason: 'already_confirmed', hint: `C-${id} 已于 ${raw.confirmed_at.slice(0, 16).replace('T', ' ')} 确认过，纸面已冻结、不许再改。要改请新开一张。` };
  }
  if (raw.status === 'applied' || raw.status === 'verified') {
    return { ok: false, reason: 'already_applied', hint: `C-${id} 已经实测过（status=${raw.status}），纸面不再补签——事后签的字不算声明。` };
  }

  const stories = getStories(db, id);
  const claims = getClaims(db, id);
  const warnings: string[] = [];
  if (!stories.length) warnings.push('没有拆故事：整单只有一句 before/after（改动小可以，改了 10+ 处不行）');
  if (!raw.plan_before && !raw.plan_after && !stories.some((s) => s.claim)) {
    warnings.push('没有任何 before→after 断言：这份纸面只说"要动什么"，没说"改成什么"');
  }
  const decls = parseList(raw.declared_touch).length;
  if (stories.length > BUDGET.stories) warnings.push(`故事 ${stories.length} 条 > ${BUDGET.stories}：建议拆成多次提交，一次超过 3 条独立逻辑很难逐条审`);
  if (decls > BUDGET.decls) warnings.push(`声明了 ${decls} 个文件/符号 > ${BUDGET.decls}：范围偏大，先想想能不能少碰几个`);
  // 有原话、没提炼版：本机自己看没问题，一旦外发就会把"随手的个人语句"带出去
  if (raw.quote && !raw.intent_ai) {
    warnings.push('有原话但没有提炼版（intent_ai）：外发时会带出与改代码无关的个人语句；用 codemap logic tag ' + id + ' --intent-ai "…" 补一栏');
  }

  const at = nowIso();
  const hash = paperHash({ intent: raw.intent, planBefore: raw.plan_before, planAfter: raw.plan_after, stories, claims });
  db.prepare("UPDATE changes SET status = 'confirmed', confirmed_at = ?, frozen_hash = ? WHERE id = ?").run(at, hash, id);
  appendEvent(db, 'logic.confirm', { id, who, hash, stories: stories.length, claims: claims.length, warnings });
  return { ok: true, data: { id, at, frozenHash: hash, stories, claims, warnings } };
}

/** 冻结之后纸面被动过吗？返回 now 哈希供对照。 */
export function paperDrift(
  db: SqliteDatabase,
  id: number,
): { frozen: string | null; now: string; intact: boolean | null } {
  const raw = db.prepare('SELECT intent, plan_before, plan_after, frozen_hash FROM changes WHERE id = ?').get(id) as
    | { intent: string | null; plan_before: string | null; plan_after: string | null; frozen_hash: string | null }
    | undefined;
  if (!raw) return { frozen: null, now: '', intact: null };
  const now = paperHash({ intent: raw.intent, planBefore: raw.plan_before, planAfter: raw.plan_after, stories: getStories(db, id), claims: getClaims(db, id) });
  return { frozen: raw.frozen_hash, now, intact: raw.frozen_hash ? raw.frozen_hash === now : null };
}

function rowToChange(db: SqliteDatabase, raw: RawRow, withUnits: boolean): ChangeRow {
  const eids = parseNums(raw.elements);
  const elements = eids.length
    ? (db
        .prepare(`SELECT eid, name, type FROM elements WHERE eid IN (${eids.map(() => '?').join(',')})`)
        .all(...eids) as Array<{ eid: number; name: string | null; type: string | null }>)
    : [];
  const units: ChangeUnitRow[] = withUnits
    ? (db
        .prepare(
          `SELECT eid, path, unit, kind, before_hash, after_hash, lines_added, lines_removed, out_of_scope, why, evidence
           FROM change_units WHERE change_id = ? ORDER BY out_of_scope DESC, id ASC`,
        )
        .all(raw.id) as Array<{
        eid: number | null;
        path: string;
        unit: string | null;
        kind: string;
        before_hash: string | null;
        after_hash: string | null;
        lines_added: number;
        lines_removed: number;
        out_of_scope: number;
        why: string | null;
        evidence: string | null;
      }>)
        .map((u) => ({
          eid: u.eid,
          path: u.path,
          unit: u.unit,
          kind: u.kind,
          beforeHash: u.before_hash,
          afterHash: u.after_hash,
          linesAdded: Number(u.lines_added ?? 0),
          linesRemoved: Number(u.lines_removed ?? 0),
          outOfScope: Number(u.out_of_scope ?? 0) === 1,
          why: u.why,
          evidence: u.evidence,
        }))
    : [];
  const declaredTouch = parseList(raw.declared_touch);
  const declaredNotTouch = parseList(raw.declared_not_touch);
  const status = raw.status && (PLAN_STATUSES as readonly string[]).includes(raw.status) ? (raw.status as PlanStatus) : null;
  // 列表不带单元明细（省查询），但"实测 n 单元 / 越界 m"要从 scope_stat 里给出来，
  // 否则左边的流水永远显示"未实测"，跟右边的实测区自相矛盾。
  const stat = parseStat(raw.scope_stat);
  const stories = withUnits ? getStories(db, raw.id) : [];
  const claims = withUnits ? getClaims(db, raw.id) : [];
  const frozenHash = raw.frozen_hash ?? null;
  // 老纸面（step4 修好之前落的）只有故事表里有 notTouch，整单那列是空的。
  // 读时补齐、不改库：否则同一张纸面，故事卡说"不动 slots.ts"，实测却报"声明外"。
  const notTouch = declaredNotTouch.length
    ? declaredNotTouch
    : [...new Set(stories.flatMap((s) => s.notTouch))].filter(Boolean);
  // 只在详情里校验漂移：列表要扫 200 条，没必要为每条算两次哈希
  const frozenIntact = !withUnits || !frozenHash
    ? null
    : paperHash({ intent: raw.intent, planBefore: raw.plan_before, planAfter: raw.plan_after, stories, claims }) === frozenHash;
  return {
    id: Number(raw.id),
    projectId: raw.project_id == null ? null : Number(raw.project_id),
    at: raw.at,
    source: raw.source,
    intent: raw.intent,
    summary: raw.summary,
    status,
    hasPlan: declaredTouch.length > 0,
    declaredTouch,
    declaredNotTouch: notTouch,
    planBefore: raw.plan_before,
    planAfter: raw.plan_after,
    baseCommit: raw.base_commit,
    commitSha: raw.commit_sha,
    outOfScope: parseNums(raw.out_of_scope),
    scopeStat: stat,
    unitCount: codeUnitCount(db, raw.id) ?? Number(stat?.units ?? 0),
    oosCount: codeOosCount(db, raw.id) ?? Number(stat?.oos ?? 0),
    elements,
    units,
    resolvedTouch: declaredTouch.length ? resolveDeclared(db, declaredTouch) : [],
    resolvedNotTouch: notTouch.length ? resolveDeclared(db, notTouch) : [],
    stories,
    claims,
    confirmedAt: raw.confirmed_at ?? null,
    frozenHash,
    frozenIntact,
    retro: Number(raw.retro ?? 0) === 1,
    late: Number(raw.late ?? 0) === 1,
    // 老库/旧行没记过原话：给空串，别让页面显示 undefined
    quote: raw.quote ?? '',
    quoteNote: raw.quote_note ?? '',
    uid: raw.uid ?? '',
    intentAi: raw.intent_ai ?? '',
    aiModel: raw.ai_model ?? '',
    aiEffort: raw.ai_effort ?? '',
    aiAgent: raw.ai_agent ?? '',
    aiAgentKey: raw.ai_agent_key ?? '',
    aiAgentVersion: raw.ai_agent_version ?? '',
    aiModelKey: raw.ai_model_key ?? '',
    aiEffortRaw: raw.ai_effort_raw ?? '',
    aiSource: raw.ai_source ?? '',
  };
}

export function listChanges(db: SqliteDatabase, limit = 60, projectId?: number | null): ChangeRow[] {
  const n = Math.max(1, Math.min(500, limit));
  const rows = (
    projectId == null
      ? db.prepare(`SELECT ${SELECT_COLS} FROM changes ORDER BY id DESC LIMIT ?`).all(n)
      : db.prepare(`SELECT ${SELECT_COLS} FROM changes WHERE project_id = ? ORDER BY id DESC LIMIT ?`).all(Number(projectId), n)
  ) as RawRow[];
  return rows.map((r) => rowToChange(db, r, false));
}

export function getChange(db: SqliteDatabase, id: number): LogicResult<ChangeRow> {
  const raw = db.prepare(`SELECT ${SELECT_COLS} FROM changes WHERE id = ?`).get(id) as RawRow | undefined;
  if (!raw) return { ok: false, reason: 'not_found', hint: `没有 C-${id}（codemap logic list 看现有的）。` };
  return { ok: true, data: rowToChange(db, raw, true) };
}

/** 终端渲染：给 CLI 用，≤40 行；界面走 /api/logic/*，不共用这段。 */
export function renderPlan(ch: ChangeRow): string {
  const lines: string[] = [];
  const d = new Date(ch.at);
  const stamp = Number.isNaN(d.getTime())
    ? ch.at.slice(0, 16).replace('T', ' ')
    : d.toLocaleString('sv-SE').slice(0, 16); // 库内存 UTC，终端按本机时区显示
  lines.push(`C-${ch.id}  ${stamp}  [${ch.status ?? '未声明'}]  ${ch.intent ?? ''}`);
  if (ch.summary) lines.push(`  摘要：${ch.summary}`);
  // 先给提炼版，再给原话：看的人先读"要改什么"，再读"我当时怎么说的"
  if (ch.intentAi) {
    const ai = ch.intentAi.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    lines.push(`  需求（提炼）：${ai[0] ?? ''}`);
    for (const s of ai.slice(1)) lines.push(`              ${s}`);
  }
  if (ch.quote) {
    const q = ch.quote.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    lines.push(`  你说：${q[0] ?? ''}`);
    for (const s of q.slice(1)) lines.push(`        ${s}`);
    if (ch.quoteNote) lines.push(`  核对：${ch.quoteNote}`);
  }
  if (ch.aiAgent) {
    const ver = ch.aiAgentVersion ? ` ${ch.aiAgentVersion}` : '';
    const key = ch.aiAgentKey ? ` [${ch.aiAgentKey}]` : '';
    lines.push(`  agent：${ch.aiAgent}${ver}${key}`);
  }
  if (ch.aiModel || ch.aiModelKey) {
    const model = ch.aiModel || ch.aiModelKey;
    lines.push(`  模型：${model}${ch.aiEffort ? ` · ${ch.aiEffort}` : ''}`);
  }
  if (ch.late) lines.push('  ⚠ 提交时补记：纸面写在代码之后（照对话补的，不是改前声明）');
  if (ch.confirmedAt) {
    const t = new Date(ch.confirmedAt);
    const when = Number.isNaN(t.getTime()) ? ch.confirmedAt.slice(0, 16) : t.toLocaleString('sv-SE').slice(0, 16);
    lines.push(
      ch.frozenIntact === false
        ? `  ⚠ 纸面已于 ${when} 冻结，但内容与冻结时不一致（被改过；哈希 ${ch.frozenHash}）`
        : `  纸面已冻结 ${when}（hash ${ch.frozenHash}）：声明不再可改`,
    );
  } else if (ch.hasPlan && ch.status === 'draft') {
    lines.push('  纸面未确认（draft）：AI 自己写、自己还没签过字，不能当验收依据');
  }
  if (!ch.hasPlan) {
    lines.push('  声明：无（v7 之前的老账）—— 只能显示"未声明"，不代表"无越界"');
    return lines.join('\n');
  }
  if (ch.stories.length > 1 || (ch.stories.length === 1 && ch.stories[0]!.title)) {
    lines.push(`  故事 ${ch.stories.length} 条：`);
    for (const s of ch.stories) {
      lines.push(`   · ${s.key} ${s.title}${s.claim ? ` —— ${s.claim}` : '（没写 before→after）'}`);
      lines.push(`      动 ${s.touch.length}：${s.touch.join(' · ')}${s.notTouch.length ? ` ｜ 不动 ${s.notTouch.length}：${s.notTouch.join(' · ')}` : ''}`);
    }
  }
  if (ch.claims.length) lines.push(`  单元级断言 ${ch.claims.length} 条（页面三方对照里"声明"那一列）`);
  const fmt = (u: DeclaredUnit) => (u.kind === 'unresolved' ? `${u.name}（未命中）` : `${u.name}（${u.kind}·${u.units} 单元）`);
  lines.push(`  要动 ${ch.resolvedTouch.length}：${ch.resolvedTouch.map(fmt).join(' · ')}`);
  if (ch.resolvedNotTouch.length) lines.push(`  不动 ${ch.resolvedNotTouch.length}：${ch.resolvedNotTouch.map(fmt).join(' · ')}`);
  if (ch.planBefore) lines.push(`  原来：${ch.planBefore}`);
  if (ch.planAfter) lines.push(`  现在：${ch.planAfter}`);
  if (ch.baseCommit) lines.push(`  基准：${ch.baseCommit}`);
  const miss = [...ch.resolvedTouch, ...ch.resolvedNotTouch].filter((u) => u.kind === 'unresolved');
  if (miss.length) lines.push(`  ⚠ 未命中 ${miss.length}：${miss.map((m) => m.name).join(' · ')}（库里没有这个模块/文件/符号）`);
  if (!ch.units.length) lines.push('  实测：无（diff 在 step2；现在只有声明）');
  return lines.join('\n');
}
