/**
 * pulse：这个项目在推进还是在打转（P5）。
 *
 * 时间桶用**本机日期**（库里存 UTC ISO）。全部只读：git log、elements.created_at、
 * field_history、events(batch.end)。不猜趋势，只把"过去 N 天发生了什么"摊成可比的数。
 */

import { execFileSync } from 'node:child_process';
import type { SqliteDatabase } from '../store/sqlite.js';

export interface PulseDay {
  day: string;
  commits: number;
  added: number;
  writes: number;
  noop: number;
  redToGreen: number;
  extracts: number;
}

export interface PulseData {
  days: number;
  from: string;
  to: string;
  commits: number;
  added: number;
  writes: number;
  humanWrites: number;
  agentWrites: number;
  noop: number;
  extractions: number;
  redToGreen: number;
  byDay: PulseDay[];
}

function localDay(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(0, 10);
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function dayRange(days: number): { from: string; to: string; list: string[] } {
  const now = new Date();
  const list: string[] = [];
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i);
    const p = (n: number): string => String(n).padStart(2, '0');
    list.push(`${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`);
  }
  return { from: list[0]!, to: list[list.length - 1]!, list };
}

function gitCommitsByDay(root: string, days: number): Map<string, number> {
  const out = new Map<string, number>();
  try {
    const text = execFileSync('git', ['-C', root, 'log', `--since=${days} days ago`, '--date=short', '--format=%ad'], {
      encoding: 'utf8',
      timeout: 1500,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    for (const line of text.split(/\r?\n/)) {
      const day = line.trim();
      if (day) out.set(day, (out.get(day) ?? 0) + 1);
    }
  } catch {
    /* 不是 git 仓 / 没 git：静默当 0 */
  }
  return out;
}

export function pulseData(db: SqliteDatabase, root: string, days = 14): PulseData {
  const safeDays = Math.max(1, Math.min(90, days));
  const { from, to, list } = dayRange(safeDays);
  const byDay = new Map<string, PulseDay>(list.map((d) => [d, { day: d, commits: 0, added: 0, writes: 0, noop: 0, redToGreen: 0, extracts: 0 }]));
  const bump = (iso: string, key: keyof Omit<PulseDay, 'day'>, n = 1): void => {
    const b = byDay.get(localDay(iso));
    if (b) b[key] += n;
  };

  for (const [day, n] of gitCommitsByDay(root, safeDays)) {
    const b = byDay.get(day);
    if (b) b.commits += n;
  }

  for (const r of db.prepare('SELECT created_at FROM elements WHERE deleted_at IS NULL').all() as Array<{ created_at: string }>) {
    bump(r.created_at, 'added');
  }

  let humanWrites = 0;
  let agentWrites = 0;
  let noop = 0;
  let redToGreen = 0;
  const rows = db
    .prepare('SELECT at, before, after, author_kind FROM field_history')
    .all() as Array<{ at: string; before: string | null; after: string | null; author_kind: string | null }>;
  for (const r of rows) {
    bump(r.at, 'writes');
    if (r.author_kind === 'human') humanWrites++;
    else if (r.author_kind === 'agent') agentWrites++;
    if (r.before === r.after) {
      noop++;
      bump(r.at, 'noop');
    }
    if (r.before === '"missing"' && r.after === '"done"') {
      redToGreen++;
      bump(r.at, 'redToGreen');
    }
  }

  let extractions = 0;
  for (const r of db
    .prepare("SELECT at, source FROM events WHERE type = 'batch.end' AND (source = 'extract' OR source = 'scan')")
    .all() as Array<{ at: string; source: string }>) {
    extractions++;
    bump(r.at, 'extracts');
  }

  const ordered = list.map((d) => byDay.get(d)!);
  return {
    days: safeDays,
    from,
    to,
    commits: ordered.reduce((s, x) => s + x.commits, 0),
    added: ordered.reduce((s, x) => s + x.added, 0),
    writes: ordered.reduce((s, x) => s + x.writes, 0),
    humanWrites,
    agentWrites,
    noop,
    extractions,
    redToGreen,
    byDay: ordered,
  };
}
