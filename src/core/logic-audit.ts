/**
 * 回审（step5）：**把纸面逐条对到实测上，给出「兑现 / 落空 / 无法判定」。**
 *
 * 只有这一件事，不做别的：
 *   - 不新表、不落库：回审是派生视图，跟分组一样现算（数据同一份，两个看法）。
 *   - 不做自然语言匹配：故事里那句散文不进判定。"声明说要加校验"对不对得上，
 *     是模型的事；用字符串猜「加校验」＝「多了一条 if」，猜出来的是假精度。
 *   - 不重算槽位：直接吃 `groupChange` 已经算好的 `changedSlots`。
 *     否则同一批单元会被扫两遍，两处结论还可能不一致。
 *
 * 判定规则（就三条，能一眼复述）：
 *   1. claim 写了槽位 → 实测动的格子里有它＝兑现，没有＝**落空**（说改 guard 却没动 guard）
 *   2. claim 只写了单元 → 实测是 behavior/contract＝兑现，落成 refactor＝**落空**
 *   3. 单元取不到槽位（新增符号 / 索引过期 / 非代码）→ **无法判定**，并说清为什么
 *
 * 另外报一件最该被看见的事：**语义真变了、但纸面里没有它的**（未声明变化）。
 */

import type { SqliteDatabase } from '../store/sqlite.js';
import type { ChangeRow, Claim } from './logic.js';
import { groupChange } from './logic-group.js';
import type { GroupUnit } from './logic-group.js';
import type { SlotName } from './slots.js';
import { slotsFor } from './slots.js';

export type ClaimVerdict = 'kept' | 'missed' | 'unknown';

/** 截一句，别让一句"证据"撑满一行 */
function oneLine(s: string, max: number): string {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > max ? t.slice(0, max) + '…' : t;
}

export interface ClaimCheck {
  claim: Claim;
  verdict: ClaimVerdict;
  /** 一句话说清判定依据（落空的要能对照） */
  why: string;
  /** 对应的实测单元（没找到就是 null） */
  unit: { path: string; unit: string | null; role: string; level: string | null; changedSlots: SlotName[] } | null;
}

export type AuditVerdict = 'ok' | 'review' | 'blocked';

export interface AuditReport {
  changeId: number;
  /** 纸面签过字没有（没签＝只能参考，不能验收） */
  signed: boolean;
  claims: ClaimCheck[];
  /** 语义真变了、纸面上没有的单元 */
  unclaimed: Array<Pick<GroupUnit, 'path' | 'unit' | 'level' | 'changedSlots' | 'why' | 'inNotTouch'>>;
  totals: { claims: number; kept: number; missed: number; unknown: number; unclaimed: number };
  verdict: AuditVerdict;
  reason: string;
}

export function auditChange(db: SqliteDatabase, root: string, ch: ChangeRow): AuditReport {
  const g = groupChange(db, root, ch);
  const units = [...g.stories.flatMap((b) => b.units), ...g.unassigned];
  const find = (c: Claim) => units.find((u) => u.path === c.path && (u.unit ?? null) === (c.unit ?? null)) ?? null;

  const checks: ClaimCheck[] = ch.claims.map((claim) => {
    const u = find(claim);
    const pack = (verdict: ClaimVerdict, why: string): ClaimCheck => ({
      claim,
      verdict,
      why,
      unit: u ? { path: u.path, unit: u.unit, role: u.role, level: u.level, changedSlots: u.changedSlots } : null,
    });

    if (!u) {
      return pack('unknown', '实测里没有这个单元（没改到 / 路径写错 / 抽取没覆盖）');
    }
    if (u.role === 'new') {
      // 新造物没有"原来"，比不了前后。但**能核一件事**：声明说它有个 guard，
      // 那这一格现在到底有没有字。只核存在、不核措辞（措辞对不对是人的事）。
      if (claim.slot === 'delta') return pack('kept', '新造物（base 里没有）：这条单元是新加的');
      if (!claim.slot) return pack('unknown', '新造物（base 里没有"原来"）：整单元声明，机器无从对照');
      const now = slotsFor(db, root, { path: claim.path, unit: claim.unit });
      if ('error' in now) return pack('unknown', `新造物：取不到现在的槽位（${now.error}）`);
      const cell = now.slots.find((s) => s.slot === claim.slot);
      if (!cell?.text) return pack('missed', `声明这个新单元有 ${claim.slot}，实测那一格是空的`);
      return pack('kept', `新造物：只核到 ${claim.slot} 有内容（「${oneLine(cell.text, 26)}」），措辞对不对要人读`);
    }
    if (u.role === 'file' || u.role === 'unknown') {
      return pack('unknown', u.why);
    }
    // delta＝「这条单元的逻辑原来是什么、现在是什么」的人话，不是某一格断言：
    // 只核"这条单元确实变了"，措辞对不对由人读。
    if (claim.slot === 'delta') {
      return u.changedSlots.length || u.level
        ? pack('kept', `实测这条单元确实变了（${u.changedSlots.join(', ') || u.level}）`)
        : pack('missed', '声明这条单元逻辑有变，实测六格全同、也没取到变化');
    }
    if (claim.slot) {
      return u.changedSlots.includes(claim.slot as SlotName)
        ? pack('kept', `实测这一格确实变了（动了 ${u.changedSlots.join(', ')}）`)
        : pack('missed', `声明要改 ${claim.slot}，实测只动了 ${u.changedSlots.join(', ') || '无（六格全同）'}`);
    }
    return u.level === 'behavior' || u.level === 'contract'
      ? pack('kept', `实测 ${u.level}（动了 ${u.changedSlots.join(', ')}）`)
      : pack('missed', `声明这一单元改了逻辑，实测是 ${u.level ?? '纯重构'}（动了 ${u.changedSlots.join(', ') || '无'}）`);
  });

  // 未声明变化：语义真变了（root），但没有任何一条 claim 指向它。
  // 追认单不报这个：它本来就没有声明，"没写在纸面上"是必然，报出来只是噪音。
  const unclaimed = ch.retro
    ? []
    : units
        .filter((u) => u.role === 'root' && !ch.claims.some((c) => c.path === u.path && (c.unit ?? null) === (u.unit ?? null)))
        .map((u) => ({ path: u.path, unit: u.unit, level: u.level, changedSlots: u.changedSlots, why: u.why, inNotTouch: u.inNotTouch }));

  const kept = checks.filter((c) => c.verdict === 'kept').length;
  const missed = checks.filter((c) => c.verdict === 'missed').length;
  const unknown = checks.filter((c) => c.verdict === 'unknown').length;

  // 三态结论。宁可多说一句"要看"，也不要给一个没人能据以行动的"通过"。
  let verdict: AuditVerdict = 'ok';
  let reason = '声明与实测对得上';
  if (ch.retro) {
    // 追认单：事后补的，没有"改前想改什么"可对。永远不给验收结论。
    verdict = 'review';
    reason = '追认单：改动发生在记账之前，没有声明可对——只能看改了什么，不能算验收';
  } else if (!ch.hasPlan) {
    verdict = 'review';
    reason = '没有纸面（老账）：回审无从对照，只能看实测';
  } else if (!ch.confirmedAt) {
    verdict = 'review';
    reason = '纸面没签过字：回审只能当参考，不能当验收';
  } else if (missed > 0) {
    verdict = 'blocked';
    reason = `有 ${missed} 条声明落空：纸面说改的，实测没改（或改的不是那一格）`;
  } else if (unclaimed.some((u) => u.inNotTouch)) {
    // 比"没声明"更重：纸面明写了不动，还是动了
    verdict = 'blocked';
    reason = `纸面写了"不动"的地方被改了 ${unclaimed.filter((u) => u.inNotTouch).length} 处：这不是范围外，是反着来`;
  } else if (!checks.length) {
    verdict = 'review';
    reason = '纸面没有单元级断言：只有故事级一句话，逐条对照不了';
  } else if (unclaimed.length) {
    verdict = 'review';
    reason = `另有 ${unclaimed.length} 处语义变化没写在纸面上：要么补声明，要么承认碰了范围外`;
  }
  if (ch.confirmedAt && ch.frozenIntact === false) {
    verdict = 'blocked';
    reason = '纸面在冻结之后被改过（哈希不符）：这份声明不可信';
  }

  return {
    changeId: ch.id,
    signed: !!ch.confirmedAt,
    claims: checks,
    unclaimed,
    totals: { claims: checks.length, kept, missed, unknown, unclaimed: unclaimed.length },
    verdict,
    reason,
  };
}

const MARK: Record<ClaimVerdict, string> = { kept: '✔', missed: '✖', unknown: '？' };
const VERDICT_ZH: Record<AuditVerdict, string> = { ok: '可交差', review: '要看一眼', blocked: '不能交差' };

/** 终端渲染：一屏读完。明细最多各 6 条，其余给数。 */
export function renderAudit(r: AuditReport): string {
  const L: string[] = [];
  const t = r.totals;
  L.push(`C-${r.changeId} 回审【${VERDICT_ZH[r.verdict]}】${r.reason}`);
  L.push(`声明 ${t.claims} 条 → 兑现 ${t.kept} · 落空 ${t.missed} · 无法判定 ${t.unknown}`);
  const name = (c: Claim) => `${c.path.split('/').pop()}${c.unit ? '#' + c.unit : ''}${c.slot ? ':' + c.slot : ''}`;
  for (const v of ['missed', 'kept', 'unknown'] as ClaimVerdict[]) {
    const list = r.claims.filter((c) => c.verdict === v);
    if (!list.length) continue;
    L.push(` ${MARK[v]} ${v === 'kept' ? '兑现' : v === 'missed' ? '落空' : '无法判定'} ${list.length}`);
    for (const c of list.slice(0, 6)) L.push(`    ${name(c.claim)} —— ${c.why}`);
    if (list.length > 6) L.push(`    …另 ${list.length - 6} 条`);
  }
  if (r.unclaimed.length) {
    L.push(`另：${r.unclaimed.length} 处语义变化没写在纸面上`);
    for (const u of r.unclaimed.slice(0, 6)) {
      const hit = u.inNotTouch ? '【撞了"不动"清单】' : '';
      L.push(`    ● ${hit}${u.path.split('/').pop()}${u.unit ? '#' + u.unit : ''} ${u.level ?? ''}（${u.changedSlots.join(', ')}）`);
    }
    if (r.unclaimed.length > 6) L.push(`    …另 ${r.unclaimed.length - 6} 处`);
  }
  return L.join('\n');
}
