/**
 * 拆解自检（step23）：故事之间到底分不分得开。
 *
 * 规则只有一条硬线：**同一文件的不同行＝不同逻辑；行区间重叠＝分不开，应当合并成一条故事**。
 * 机器的活是判集合（重叠 / 覆盖 / 空故事），语义是否"相当"仍然由人读。
 *
 * 四种输入写法：
 *   `src/cli.ts`              整文件（最粗，和同文件任何故事都算重叠）
 *   `src/cli.ts#main`         一个符号
 *   `src/cli.ts:L120-L160`    一段行
 *   `src/cli.ts#main:L120`    符号里的某一行（行优先）
 */

import type { ChangeRow, Story } from './logic.js';

export interface SplitIssue {
  severity: 'error' | 'warn' | 'info';
  code: string;
  /** 涉及哪几条故事 */
  stories: string[];
  /** 落点（path 或 path#符号 Lx-Ly） */
  where: string;
  msg: string;
}

export interface SplitStoryView {
  key: string;
  title: string;
  before: string | null;
  after: string | null;
  spans: string[];
  hasSplit: boolean;
}

export interface SplitReport {
  changeId: number;
  /** whole＝没拆故事，以整单「改前/改后」为准；split＝拆了故事，逐条自检 */
  mode: 'whole' | 'split';
  stories: SplitStoryView[];
  issues: SplitIssue[];
  totals: { errors: number; warns: number; infos: number };
  ok: boolean;
}

export interface Span {
  raw: string;
  path: string;
  symbol: string | null;
  start: number | null;
  end: number | null;
}

export function parseSpan(raw: string): Span | null {
  const t = String(raw || '').trim();
  if (!t) return null;
  const m = /^(?<path>[^#:]+?)(?:#(?<sym>[^:]+?))?(?::L(?<s>\d+)(?:-L?(?<e>\d+))?)?$/.exec(t);
  if (!m || !m.groups) return null;
  const path = (m.groups.path ?? '').trim();
  if (!path) return null;
  const symbol = m.groups.sym?.trim() || null;
  const start = m.groups.s ? Number(m.groups.s) : null;
  const end = start == null ? null : m.groups.e ? Number(m.groups.e) : start;
  if (start != null && end != null && end < start) return null;
  return { raw: t, path, symbol, start, end };
}

/** 两段范围是否重叠；返回重叠说明，null＝不重叠（或无法证明重叠）。 */
function overlapOf(a: Span, b: Span): string | null {
  if (a.path !== b.path) return null;
  const aFile = !a.symbol && a.start == null;
  const bFile = !b.symbol && b.start == null;
  if (aFile || bFile) return `整文件 ${a.path} 与同文件的故事重叠`;
  if (a.start != null && b.start != null) {
    const a2 = a.end ?? a.start;
    const b2 = b.end ?? b.start;
    return a.start <= b2 && b.start <= a2 ? `L${a.start}-${a2} 与 L${b.start}-${b2} 重叠` : null;
  }
  if (a.symbol && b.symbol) return a.symbol === b.symbol ? `符号 ${a.symbol} 被两条故事同时声明` : null;
  // 一行段 + 一符号：无法证明重叠，按不同逻辑处理（行范围是更细的声明）
  return null;
}

function touchHits(touch: string, span: Span): boolean {
  const t = String(touch || '').trim();
  if (!t) return false;
  if (t === '.' || t === '') return true;
  const hash = t.indexOf('#');
  if (hash > 0) {
    const p = t.slice(0, hash);
    const s = t.slice(hash + 1);
    return p === span.path && (!span.symbol || span.symbol === s);
  }
  return span.path === t || span.path.startsWith(`${t}/`);
}

/**
 * 拆解自检。只读纸面（故事的双句与行范围），不看实测：
 * 这一关要在写代码**之前**就能过；写完之后再由 audit 核"故事有没有落地"。
 */
export function checkSplit(ch: ChangeRow): SplitReport {
  const stories = ch.stories;
  const issues: SplitIssue[] = [];
  const add = (severity: SplitIssue['severity'], code: string, keys: string[], where: string, msg: string): void => {
    issues.push({ severity, code, stories: keys, where, msg });
  };

  const views: SplitStoryView[] = stories.map((s: Story) => ({
    key: s.key,
    title: s.title,
    before: s.before,
    after: s.after,
    spans: s.spans,
    hasSplit: !!(s.before || s.after || s.spans.length),
  }));
  const hasSplit = views.some((v) => v.hasSplit);

  // 没拆故事＝合法形态（整单双句）。拆解是更好的展示，不是必须：
  // 拆得清就拆，拆不清就退回整单「改前行为 → 改后行为」，别再硬凑 A/B/C。
  if (!stories.length) {
    add('info', 'whole-mode', [], '', '没拆故事：以整单「改前 → 改后」为准。拆得清才拆；拆不清不用硬拆');
    return { changeId: ch.id, mode: 'whole', stories: views, issues, totals: count(issues), ok: true };
  }

  if (!hasSplit) {
    add('warn', 'no-spans', [], '', '故事都没有 before/after/spans（v16 之前的老账）：拆解无从自检；新账请写整单双句，或给每条故事写双句');
    return { changeId: ch.id, mode: 'split', stories: views, issues, totals: count(issues), ok: true };
  }

  // 1) 每条故事都要有双句与范围
  for (const s of stories) {
    const hasRange = s.spans.length > 0 || s.touch.length > 0;
    if (!hasRange) add('error', 'empty-story', [s.key], '', `故事 ${s.key} 没有 spans/touch：它到底改哪里？`);
    if (!s.before) add('error', 'no-before', [s.key], '', `故事 ${s.key} 没写「改前行为」：拆出来的这一条是什么，读不出来。拆不清就合并成一条，或退回整单双句`);
    if (!s.after) add('error', 'no-after', [s.key], '', `故事 ${s.key} 没写「改后行为」：拆不清就合并成一条，或退回整单双句`);
    if (s.before && s.after && s.before.trim() === s.after.trim())
      add('error', 'same-before-after', [s.key], '', `故事 ${s.key} 的改前与改后是同一句话：没说清变化`);
  }

  // 2) 同文件的行区间不得重叠；重叠＝分不开，应合并
  const parsed = stories.map((s) => ({
    key: s.key,
    spans: s.spans.map(parseSpan).filter((x): x is Span => !!x),
    bad: s.spans.filter((x) => !parseSpan(x)),
  }));
  for (const p of parsed) {
    for (const bad of p.bad) add('error', 'bad-span', [p.key], bad, `故事 ${p.key} 的范围写法看不懂：「${bad}」（用 path、path#符号、path:L起-止）`);
  }
  for (let i = 0; i < parsed.length; i++) {
    for (let j = i + 1; j < parsed.length; j++) {
      const a = parsed[i]!;
      const b = parsed[j]!;
      for (const sa of a.spans) {
        for (const sb of b.spans) {
          const why = overlapOf(sa, sb);
          if (why) add('error', 'overlap', [a.key, b.key], sa.path, `故事 ${a.key} 与 ${b.key} 分不开：${why}。要么改行范围，要么合并成一条故事`);
        }
      }
    }
  }

  // 3) 故事范围必须落在整单 touch 里；整单 touch 的每一项也应有故事认领
  for (const p of parsed) {
    for (const sp of p.spans) {
      if (!ch.declaredTouch.some((t) => touchHits(t, sp)))
        add('error', 'span-outside-touch', [p.key], sp.path, `故事 ${p.key} 的范围 ${sp.raw} 不在整单要动清单里：拆出来的故事越过了整单声明`);
    }
  }
  for (const t of ch.declaredTouch) {
    const hit = parsed.some((p) => p.spans.some((sp) => touchHits(t, sp)));
    if (!hit) add('warn', 'touch-uncovered', [], t, `整单声明要动 ${t}，但没有一条故事认领它：拆解漏了`);
  }

  // 4) 改后一句话重复：多半是没拆开
  const seen = new Map<string, string>();
  for (const s of stories) {
    const key = (s.after || '').replace(/\s+/g, '');
    if (!key) continue;
    const prev = seen.get(key);
    if (prev) add('warn', 'dup-after', [prev, s.key], '', `故事 ${prev} 与 ${s.key} 的「改后」是同一句：可能是一件事被拆成了两条`);
    else seen.set(key, s.key);
  }

  const totals = count(issues);
  return { changeId: ch.id, mode: 'split', stories: views, issues, totals, ok: totals.errors === 0 };
}

function count(issues: SplitIssue[]): { errors: number; warns: number; infos: number } {
  return {
    errors: issues.filter((i) => i.severity === 'error').length,
    warns: issues.filter((i) => i.severity === 'warn').length,
    infos: issues.filter((i) => i.severity === 'info').length,
  };
}

export function renderSplit(r: SplitReport): string {
  const L: string[] = [];
  const tail = [`${r.totals.errors} 错`, `${r.totals.warns} 提醒`];
  if (r.totals.infos) tail.push(`${r.totals.infos} 说明`);
  const verdict = r.mode === 'whole' ? '整单双句 · 未拆' : r.ok ? (r.totals.warns ? '通过（有提醒）' : '通过') : '不通过';
  L.push(`C-${r.changeId} 拆解自检【${verdict}】${tail.join(' · ')}`);
  for (const s of r.stories) {
    const head = s.hasSplit ? `${s.before || '（没写改前）'} → ${s.after || '（没写改后）'}` : '（没有 before/after）';
    L.push(`  ${s.key} ${s.title}`);
    L.push(`    ${head}`);
    if (s.spans.length) L.push(`    范围：${s.spans.join(' · ')}`);
  }
  if (r.issues.length) {
    L.push('');
    for (const i of r.issues) {
      const tag = i.severity === 'error' ? '✖' : i.severity === 'warn' ? '⚠' : 'ℹ';
      L.push(`  ${tag} [${i.code}]${i.stories.length ? ' ' + i.stories.join('/') : ''} ${i.msg}`);
    }
  }
  return L.join('\n');
}