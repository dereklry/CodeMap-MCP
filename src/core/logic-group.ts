/**
 * 故事分组（step4）：把「一次提交 N 个单元」压成「N 条逻辑故事」，并给每个单元定角色。
 *
 * 为什么不用调用图切故事——实测否证过：C-59 的 49 单元在 relations 里只有 22 条边，
 * 切出 25 个连通分量，其中 22 个是孤立的类型/常量（没人 `calls` 一个 interface），
 * 而最大的那个分量把「新造模块 19 函数」和「cli 一行」黏成一条，看着像一条逻辑、其实是三件事。
 * 图既切太碎又切太粗，两头都错。
 *
 * 所以故事只能来自**声明**（人改前写的意图），本模块只做两件机械的事：
 *   1) 归属：单元路径落在哪条故事的 touch 里 → 归那条（多条命中取最具体的）
 *   2) 归置：root（语义真变了）/ echo（只是跟着改）/ new（整份新造）/ passive（声明性单元）
 *
 * 「必读」= root 的个数。它才是人真正要看的东西，其余默认折叠。
 */

import type { SqliteDatabase } from '../store/sqlite.js';
import { spawnSync } from 'node:child_process';
import { repoPrefix } from './logic-diff.js';
import type { ChangeRow, Claim } from './logic.js';
import { diffSlots, semanticLevel, slotsFor } from './slots.js';
import type { SemanticLevel, SlotName } from './slots.js';

export type UnitRole = 'root' | 'echo' | 'new' | 'passive' | 'file' | 'unknown';

export interface GroupUnit {
  path: string;
  unit: string | null;
  kind: string;
  linesAdded: number;
  linesRemoved: number;
  outOfScope: boolean;
  inNotTouch: boolean;
  level: SemanticLevel | null;
  role: UnitRole;
  /** 实测动了哪几格。回审（logic audit）拿它跟纸面写的槽位对，不再重算一遍 */
  changedSlots: SlotName[];
  /** 为什么归这一类：给人一句话，不给人猜 */
  why: string;
  /** 这条单元有没有对应的单元级声明 */
  claimed: Claim[];
  /** 这条单元的逻辑「原来 → 现在」，一句话（人写，读用；不是六格断言） */
  delta: string | null;
  /** 归到这条故事靠什么：断言点到（claim）还是声明范围（touch） */
  by: 'claim' | 'touch';
}

export interface StoryBucket {
  key: string;
  title: string;
  intent: string | null;
  claim: string | null;
  touch: string[];
  notTouch: string[];
  units: GroupUnit[];
  counts: Record<UnitRole, number>;
  levels: Record<SemanticLevel, number>;
  oos: number;
  /** 有几条单元是断言（path#符号）直接认领的——页面写「按断言 N」 */
  byClaim: number;
}

export interface GroupReport {
  changeId: number;
  base: string | null;
  head: string | null;
  /** 有没有真声明（老账没有：只能给"未声明"，不能给"未归属 0"） */
  declared: boolean;
  stories: StoryBucket[];
  unassigned: GroupUnit[];
  /** 非代码文件（md/json/配置）：只报"还动了这几个"，不算逻辑单元，不进越界账 */
  others: Array<{ path: string; linesAdded: number; linesRemoved: number }>;
  totals: {
    files: number;
    units: number;
    stories: number;
    /** 必读＝root 数 */
    needRead: number;
    oos: number;
    notTouchHit: number;
    others: number;
  };
  warnings: string[];
}

const ZERO_ROLE: Record<UnitRole, number> = { root: 0, echo: 0, new: 0, passive: 0, file: 0, unknown: 0 };
const ZERO_LEVEL: Record<SemanticLevel, number> = { refactor: 0, contract: 0, behavior: 0, dependency: 0 };

/** 抽取器认识的后缀（与 logic-diff 的 EXTRACTABLE 同一份）；其余（.md/.sql/.json）没有逻辑单元 */
const CODE_EXT = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.py', '.html', '.htm']);
const extOf = (p: string): string => {
  const i = p.lastIndexOf('.');
  return i < 0 ? '' : p.slice(i).toLowerCase();
};

/** 声明写法 → 是否命中这个单元。与 logic-diff 的 buildMatcher 同一套语义（模块/文件/文件#符号）。 */
function matchScore(touch: string, path: string, unit: string | null, modules: Set<string>): number | null {
  const t = touch.trim();
  if (!t) return null;
  if (t.includes('#')) {
    const [p, s] = t.split('#', 2);
    return p && s && p === path && unit === s ? 1000 + p.length : null;
  }
  if (modules.has(t)) {
    const prefix = t === '.' ? '' : `${t}/`;
    const hit = t === '.' ? !path.includes('/') : path === t || path.startsWith(prefix);
    return hit ? 10 + t.length : null;
  }
  return t === path ? 500 + path.length : null;
}

function moduleNames(db: SqliteDatabase): Set<string> {
  return new Set(
    (db.prepare("SELECT name FROM elements WHERE type = 'code_module' AND deleted_at IS NULL").all() as Array<{ name: string }>).map((r) => r.name),
  );
}

/**
 * 单元角色。判定顺序有讲究：
 *   file（非代码/文件级）先判——`.md` 没有逻辑单元，拿它算六格是假精度；
 *   new（整份新文件）——它的 16 个函数不该逐个判级，它们是一个新造物；
 *   passive 在 root 之前——声明性单元（无分支、无依赖）即使 output 变了也只是"类型加了个成员"，
 *     不该跟"改了 guard 的行为变"并排摆在"必读"里；
 *   判不出来就说 unknown，不猜。
 */
function classifyUnit(
  db: SqliteDatabase,
  root: string,
  u: ChangeRow['units'][number],
  base: string | null,
  cache: Map<string, string | null>,
  isNewFile: boolean,
  /** 这条账"现在"该读哪份代码：老账存的是提交 sha，就按提交读；否则读工作区 */
  afterRef: string | null = null,
): { level: SemanticLevel | null; role: UnitRole; why: string; changedSlots?: SlotName[] } {
  if (!CODE_EXT.has(extOf(u.path))) {
    return { level: null, role: 'file', why: `${extOf(u.path) || '无后缀'} 不在抽取范围：没有逻辑单元，只有文件级改动` };
  }
  if (isNewFile) return { level: null, role: 'new', why: '整份新增文件（base 里没有），当一个新造物看' };
  // 文件级单元＝落在所有符号之外（导入、常量区、注释）；`@top` 是 html/mjs 的顶层伪符号。
  // 这两类拿"整段代码"去算六格只会得到"全同"的假结论，直接说清楚。
  if (!u.unit || u.unit.startsWith('@')) {
    return { level: null, role: 'file', why: '文件级改动（落在所有符号之外：导入/常量区/注释）' };
  }
  if (!base) return { level: null, role: 'unknown', why: '没有 base：取不到"原来"，判不了语义级别' };

  const before = slotsFor(db, root, { path: u.path, unit: u.unit, commit: base, textCache: cache });
  // "现在"也要按当次提交读：拿今天的工作区去比三个月前的 base，只会得出"符号找不到"
  const after = afterRef
    ? slotsFor(db, root, { path: u.path, unit: u.unit, commit: afterRef, textCache: cache })
    : slotsFor(db, root, { path: u.path, unit: u.unit, textCache: cache });
  // base 里没有这个符号＝这次新加的符号。它不是"判不了"，是"新造物"（整份新文件同理）
  if ('error' in before && before.error.includes('新增符号')) {
    return { level: null, role: 'new', why: '新符号（base 里没有），当一个新造物看' };
  }
  if ('error' in before) return { level: null, role: 'unknown', why: before.error };
  if ('error' in after) return { level: null, role: 'unknown', why: after.error };

  const changed = diffSlots(before, after);
  const slots = changed.map((c) => c.slot as SlotName);
  const level = semanticLevel(slots);
  const a = new Map(after.slots.map((s) => [s.slot, s.text]));
  const declarative = !a.get('guard') && !a.get('depends') && !a.get('invariant');
  const keys = slots.join(', ');

  if (level === 'behavior' || level === 'contract') {
    return { level, role: 'root', why: `动了 ${keys}（${level}）`, changedSlots: slots };
  }
  if (declarative) {
    return { level: level === 'dependency' ? level : null, role: 'passive', why: '没有分支、没有依赖（类型/常量/纯导出）', changedSlots: slots };
  }
  return { level, role: 'echo', why: changed.length ? `只动了 ${keys}` : '六格全同（纯重构）', changedSlots: slots };
}

export function groupChange(db: SqliteDatabase, root: string, ch: ChangeRow): GroupReport {
  const modules = moduleNames(db);
  const base = (ch.scopeStat?.base as string | undefined) ?? ch.baseCommit ?? null;
  const head = (ch.scopeStat?.head as string | undefined) ?? ch.commitSha ?? null;
  // 只认真 sha：老账里 head 存的是 'work'，那表示"当时只测了工作区"，不能当提交去 git show
  const afterRef = head && /^[0-9a-f]{6,40}$/i.test(head) ? head : null;
  const cache = new Map<string, string | null>();

  // 没拆故事的老账：合成一条"整单"故事，仍然按 roles 归置——不要因为没拆就退回一张平表
  const stories = ch.stories.length
    ? ch.stories
    : [{ key: '·', title: ch.intent ?? '（未拆故事）', intent: null, claim: null, touch: ch.declaredTouch, notTouch: ch.declaredNotTouch }];

  const buckets = new Map<string, StoryBucket>();
  for (const s of stories) {
    buckets.set(s.key, {
      key: s.key,
      title: s.title,
      intent: s.intent,
      claim: s.claim,
      touch: s.touch,
      notTouch: s.notTouch,
      units: [],
      counts: { ...ZERO_ROLE },
      levels: { ...ZERO_LEVEL },
      oos: 0,
      byClaim: 0,
    });
  }

  const unassigned: GroupUnit[] = [];
  /**
   * 归属第一优先看断言：断言不是"范围"，是"我保证这一格会变"，它比 touch 的文件级声明更具体。
   * 同一条 story 没写（story 为空）的断言不参与认领，仍按 touch 走。
   */
  const claimOwner = new Map<string, string>();
  for (const c of ch.claims) {
    if (!c.story || !c.unit) continue;
    const k = `${c.path}#${c.unit}`;
    if (!claimOwner.has(k)) claimOwner.set(k, c.story);
  }
  /** 非代码文件走这条路：不下发给 classifyUnit（它只会拿整份文件算出"无早退"的假六格） */
  const others: Array<{ path: string; linesAdded: number; linesRemoved: number }> = [];
  // 同一条故事内，按文件缓存"base 里有没有这个文件"
  const newFileCache = new Map<string, boolean>();

  // 同一段区间会同时出 `modified` 和 `comment-only` 两行（注释行单独记）。
  // 两行同名同区间摆出来只会让人以为改了两处，这里按「路径+符号+区间」合一次，保留非注释那条。
  for (const u of collapseUnits(ch.units)) {
    // 非代码文件（md/json/yml…）不是逻辑单元：只记一笔"还动了这个文件"
    if (u.kind === 'non-code' || !CODE_EXT.has(extOf(u.path))) {
      others.push({ path: u.path, linesAdded: u.linesAdded, linesRemoved: u.linesRemoved });
      continue;
    }
    let isNewFile = newFileCache.get(u.path);
    if (isNewFile === undefined) {
      isNewFile = base ? !fileInBase(u.path, base, root) : false;
      newFileCache.set(u.path, isNewFile);
    }
    const { level, role, why, changedSlots } = classifyUnit(db, root, u, base, cache, isNewFile, afterRef);
    const claimed = ch.claims.filter((c) => c.path === u.path && (c.unit ?? null) === (u.unit ?? null));
    const delta = claimed.find((c) => c.slot === 'delta')?.text ?? null;
    const gu: GroupUnit = {
      path: u.path,
      unit: u.unit,
      kind: u.kind,
      linesAdded: u.linesAdded,
      linesRemoved: u.linesRemoved,
      outOfScope: u.outOfScope,
      // 撞不动：不认 diff 当时存下的那句 why（老纸面的 notTouch 可能是空的），
      // 用现在补齐过的清单重算——不然"我说了不动还是改了"永远报不出来
      inNotTouch: ch.declaredNotTouch.some((n) => matchScore(n, u.path, u.unit, modules) !== null) || (!!u.why && u.why.includes('不动清单')),
      level,
      role,
      changedSlots: changedSlots ?? [],
      why,
      claimed,
      delta,
      by: 'touch',
    };

    // 归属两级：断言认领 > 声明范围的具体度（文件#符号 1000+ > 文件 500+ > 模块 10+）
    const owned = u.unit ? claimOwner.get(`${u.path}#${u.unit}`) : undefined;
    let best: { key: string; score: number; by: 'claim' | 'touch' } | null = null;
    if (owned && buckets.has(owned)) best = { key: owned, score: 2000, by: 'claim' };
    for (const s of stories) {
      for (const t of s.touch) {
        const sc = matchScore(t, u.path, u.unit, modules);
        // 断言已认领时只在同一条故事内继续算分，不让 touch 抢到别处
        if (sc === null) continue;
        if (!best || (best.by === 'touch' && sc > best.score)) best = { key: s.key, score: sc, by: 'touch' };
      }
    }
    if (best && buckets.has(best.key)) {
      const b = buckets.get(best.key)!;
      gu.by = best.by;
      b.units.push(gu);
      b.counts[role] += 1;
      if (level) b.levels[level] += 1;
      if (u.outOfScope) b.oos += 1;
      if (best.by === 'claim') b.byClaim += 1;
    } else {
      unassigned.push(gu);
    }
  }

  const all = [...[...buckets.values()].flatMap((b) => b.units), ...unassigned];
  const warnings: string[] = [];
  if (!ch.hasPlan) warnings.push('没有声明（v7 之前的老账）：下面的归属只能靠猜路径，不能当"越界 0"');
  else if (!ch.confirmedAt) warnings.push('纸面未确认（draft）：AI 自己写、还没人签过字，只能观察不能验收');
  if (ch.confirmedAt && ch.frozenIntact === false) warnings.push('纸面在冻结之后被改过：哈希对不上，这份声明不可信');
  if (stories.length > 3) warnings.push(`故事 ${stories.length} 条 > 3：建议拆成多次提交`);
  if (all.length > 40) warnings.push(`单元 ${all.length} 个 > 40：范围偏大`);
  if (unassigned.length) warnings.push(`未归属 ${unassigned.length} 个单元：这是真越界（纸面里没有它们）`);

  return {
    changeId: ch.id,
    base,
    head,
    declared: ch.hasPlan,
    stories: [...buckets.values()],
    unassigned,
    others,
    totals: {
      files: new Set(all.map((u) => u.path)).size,
      units: all.length,
      stories: stories.length,
      needRead: all.filter((u) => u.role === 'root').length,
      oos: all.filter((u) => u.outOfScope).length,
      notTouchHit: all.filter((u) => u.inNotTouch).length,
      others: others.length,
    },
    warnings,
  };
}

const baseExistsCache = new Map<string, boolean>();

/** 同「路径+符号+区间」的多行合成一行（modified 与 comment-only 会同时出现），保留信息更全的那行。 */
function collapseUnits(units: ChangeRow['units']): ChangeRow['units'] {
  const out = new Map<string, ChangeRow['units'][number]>();
  for (const u of units) {
    const key = `${u.path}|${u.unit ?? ''}|${u.evidence ?? ''}`;
    const prev = out.get(key);
    if (!prev) {
      out.set(key, u);
      continue;
    }
    const better = prev.kind === 'comment-only' && u.kind !== 'comment-only' ? u : prev;
    out.set(key, {
      ...better,
      linesAdded: Math.max(prev.linesAdded, u.linesAdded),
      linesRemoved: Math.max(prev.linesRemoved, u.linesRemoved),
      outOfScope: prev.outOfScope || u.outOfScope,
    });
  }
  return [...out.values()];
}
function fileInBase(rel: string, base: string, root: string): boolean {
  const key = `${root}|${base}|${rel}`;
  const hit = baseExistsCache.get(key);
  if (hit !== undefined) return hit;
  // 仓库根可能在本项目之上（`D:\DSH-workspace`），路径必须补前缀再问 git，
  // 否则每个文件都会被判成"base 里没有"——整份全成新造物，等于没分组。
  const prefix = repoPrefix(root);
  const r = spawnSync('git', ['cat-file', '-e', `${base}:${prefix}${rel}`], { cwd: root });
  const ok = r.status === 0;
  baseExistsCache.set(key, ok);
  return ok;
}

const ROLE_ZH: Record<UnitRole, string> = { root: '必读', echo: '跟着改', new: '新造物', passive: '声明性', file: '文件级', unknown: '判不了' };
const LEVEL_ZH: Record<SemanticLevel, string> = { refactor: '纯重构', contract: '契约变', behavior: '行为变', dependency: '依赖变' };

/** 终端渲染（≤40 行）：必读逐条列，其余每个角色折成一行。 */
export function renderGroups(r: GroupReport): string {
  const L: string[] = [];
  const t = r.totals;
  const all = [...r.stories.flatMap((b) => b.units), ...r.unassigned];
  const n = (role: UnitRole) => all.filter((u) => u.role === role).length;
  L.push(
    `C-${r.changeId}  ${r.declared ? `${t.stories} 条故事` : '未声明'} ｜ ${t.files} 文件 · ${t.units} 单元` +
      (t.units
        ? ` → 必读 ${t.needRead} · 跟着改 ${n('echo')} · 新造物 ${n('new')} · 声明性 ${n('passive')} · 文件级 ${n('file')} · 判不了 ${n('unknown')}`
        : ''),
  );
  if (t.oos) L.push(`越界（声明外）${t.oos} ｜ 未归属 ${r.unassigned.length}${t.notTouchHit ? ` ｜ 撞不动 ${t.notTouchHit}` : ''}`);
  if (t.others) L.push(`另有 ${t.others} 个非代码文件（不计逻辑单元）：${r.others.map((o) => o.path).join(' · ')}`);
  for (const w of r.warnings) L.push(`⚠ ${w}`);

  const line = (u: GroupUnit, lead: string) => {
    const tag = u.level ? ` [${u.level}]` : '';
    const d = u.linesAdded || u.linesRemoved ? ` +${u.linesAdded} −${u.linesRemoved}` : '';
    return `${lead}${u.path}${u.unit ? '#' + u.unit : '(文件级)'}${tag}${d}  ${u.why}`;
  };

  for (const b of r.stories) {
    const roots = b.units.filter((u) => u.role === 'root');
    const head = `${b.key === '·' ? '' : b.key + ' '}${b.title}`;
    L.push('');
    L.push(`■ ${head}`);
    if (b.claim) L.push(`  ${b.claim}`);
    const lv = (Object.entries(b.levels) as Array<[SemanticLevel, number]>).filter(([, n]) => n > 0).map(([k, n]) => `${LEVEL_ZH[k]} ${n}`);
    L.push(`  ${b.units.length} 单元${b.byClaim ? `（按断言 ${b.byClaim}）` : ''}${lv.length ? ' ｜ ' + lv.join(' · ') : ''}${b.oos ? ` ｜ 声明外 ${b.oos}` : ''}`);
    if (b.units.length && !roots.length) L.push('  ● 没有改语义的单元（这条故事只动了写法或范围）');
    const calls = b.units.filter((u) => u.role === 'echo' && u.changedSlots.length === 1 && u.changedSlots[0] === 'depends');
    if (calls.length) L.push(`  ○ 只改调用 ${calls.length}：${brief(calls)}`);
    for (const u of roots.slice(0, 8)) {
      L.push(`  ● ${line(u, '')}`);
      if (u.delta) L.push(`      ↳ ${u.delta}`);
    }
    if (roots.length > 8) L.push(`  ● …另 ${roots.length - 8} 个必读`);
    for (const role of ['new', 'echo', 'passive', 'file', 'unknown'] as UnitRole[]) {
      const list = b.units.filter((u) => u.role === role);
      if (!list.length) continue;
      L.push(`    ${ROLE_ZH[role]} ${list.length}：${brief(list)}`);
    }
  }
  if (r.unassigned.length) {
    L.push('');
    L.push(`■ 未归属（纸面外，真越界）${r.unassigned.length}`);
    const roots = r.unassigned.filter((u) => u.role === 'root');
    for (const u of roots.slice(0, 8)) L.push(`  ✖ ${line(u, '')}`);
    if (roots.length > 8) L.push(`  ✖ …另 ${roots.length - 8} 个必读`);
    for (const role of ['new', 'echo', 'passive', 'file', 'unknown'] as UnitRole[]) {
      const list = r.unassigned.filter((u) => u.role === role);
      if (!list.length) continue;
      L.push(`    ${ROLE_ZH[role]} ${list.length}：${brief(list)}`);
    }
  }
  return L.join('\n');
}

/** 折叠成一行的名单：按文件聚成 `名字 ×n`。新造物的 20 个函数不该占 20 行。 */
function brief(list: GroupUnit[]): string {
  const byPath = new Map<string, number>();
  for (const u of list) byPath.set(u.path, (byPath.get(u.path) ?? 0) + 1);
  if (byPath.size === 1) {
    const [p, n] = [...byPath.entries()][0]!;
    const base = p.split('/').pop() ?? p;
    const units = list.map((u) => u.unit).filter((x): x is string => !!x);
    return units.length <= 3 ? `${base}${units.length ? '：' + units.join(' · ') : ''}` : `${base} 的 ${n} 个单元`;
  }
  const parts = [...byPath.entries()]
    .slice(0, 3)
    .map(([p, n]) => `${p.split('/').pop() ?? p} ×${n}`);
  return parts.join(' · ') + (byPath.size > 3 ? ' …' : '');
}
