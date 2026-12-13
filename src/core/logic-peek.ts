/**
 * 追认（peek）：给一条**没入账**的提交，现场算一次实测，不落库。
 *
 * 为什么需要它：账本里只有建过单的变更，step3a / step5 这类"当时没建单"的提交
 * 在页面上凭空消失，人只会以为没干过。但也不能替它们补一条账——补出来的"原来"
 * 是照着代码倒推的，是追认不是声明，补进账本会把缺口数字冲淡。
 *
 * 所以：看得见、读得了、不入账。页面标"未入账"，结论也只到"改了什么"，不给验收。
 */

import { spawnSync } from 'node:child_process';
import type { SqliteDatabase } from '../store/sqlite.js';
import { diffUnits, gitDiff } from './logic-diff.js';

export interface PeekUnit {
  path: string;
  unit: string | null;
  kind: string;
  added: number;
  removed: number;
  why: string | null;
}

export interface PeekReport {
  sha: string;
  at: string;
  subject: string;
  base: string;
  /** 父提交的短 sha（根提交为 null），给人看的"从哪来" */
  parent: string | null;
  files: number;
  units: PeekUnit[];
  /** 非代码文件（md/json/配置）：只报"还动了这几个"，不算逻辑单元 */
  others: Array<{ path: string; added: number; removed: number }>;
  totals: { units: number; added: number; removed: number; files: number; others: number };
}

export function peekCommit(db: SqliteDatabase, root: string, sha: string): PeekReport | { error: string } {
  const clean = sha.trim();
  if (!/^[0-9a-f]{6,40}$/i.test(clean)) return { error: `不是提交 sha：${sha}` };
  const meta = spawnSync('git', ['log', '-1', '--format=%H|%cI|%s', clean], { cwd: root, encoding: 'utf8' });
  if (meta.status !== 0) return { error: (meta.stderr || '').trim() || 'git log 取不到这条提交' };
  const [fullRaw, atRaw, ...rest] = (meta.stdout ?? '').trim().split('|');
  const full = fullRaw ?? clean;
  const at = atRaw ?? '';
  const base = `${full}^`;
  // 根提交没有父：让它跟自己比，结果是"整份新增"，比报错强
  const hasParent = spawnSync('git', ['rev-parse', '--verify', '--quiet', base], { cwd: root }).status === 0;
  // 显示父提交的真实 sha，不要显示 `xxx^`——两个 sha 前缀一样时页面会像"拿自己比自己"
  const parentSha = hasParent
    ? (spawnSync('git', ['rev-parse', '--short=8', base], { cwd: root, encoding: 'utf8' }).stdout ?? '').trim()
    : null;
  const from = hasParent ? base : full;
  const d = gitDiff(root, { base: from, head: full });
  const units = diffUnits(db, root, d.files, from);
  // 只算代码：`.md`/`.json` 不是逻辑单元，列成一行只会让"25 单元"这个数字虚高
  const code = units.filter((u) => u.kind !== 'non-code');
  const others = units
    .filter((u) => u.kind === 'non-code')
    .map((u) => ({ path: u.path, added: u.added, removed: u.removed }));
  return {
    sha: full,
    at,
    subject: rest.join('|'),
    base: from,
    parent: parentSha,
    files: new Set(code.map((u) => u.path)).size,
    units: code.map((u) => ({
      path: u.path,
      unit: u.name,
      kind: u.kind,
      added: u.added,
      removed: u.removed,
      why: u.why,
    })),
    others,
    totals: {
      units: code.length,
      added: code.reduce((s, u) => s + u.added, 0),
      removed: code.reduce((s, u) => s + u.removed, 0),
      files: new Set(code.map((u) => u.path)).size,
      others: others.length,
    },
  };
}
