/**
 * 缺口（step7）：哪些提交**压根没进账本**。
 *
 * 为什么单独做：页面上"60 条变更 · 已声明 3 · 老账 57"只覆盖"有行但没声明"那一类；
 * 完全没建单的提交连行都没有，看起来像"这仓库很干净"——它只是没被记账而已。
 * 唯一可靠的对照物是 git：台账有的 sha 集合 vs git log 的 sha 集合，差集就是缺口。
 *
 * 判"要不要紧"只看一条：这条提交有没有动代码。只动文档/配置的提交缺账是正常的。
 */

import { spawnSync } from 'node:child_process';
import type { SqliteDatabase } from '../store/sqlite.js';
import { repoPrefix } from './logic-diff.js';

/** 跟抽取器同一份后缀：抽不到的就不算"代码提交"，别拿它压人 */
const CODE_EXT = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|py)$/i;

export interface GapCommit {
  sha: string;
  at: string;
  subject: string;
  files: number;
  codeFiles: string[];
}

export interface GapReport {
  total: number;
  /** 有声明（纸面）的入账 */
  declared: number;
  /** 追认入账：有实测、没声明。不算"声明过"，但也算被看见了 */
  adopted: number;
  /** 既没声明也没追认：真正的缺口 */
  missing: number;
  /** 缺账、但只动文档/配置：不用管 */
  harmless: number;
  /** 缺账、且动了代码的条数（列表只给前 60 条） */
  codeCount: number;
  /** 缺账、且动了代码：这才是伸手就能抓的 */
  code: GapCommit[];
}

const git = (root: string, args: string[]) =>
  spawnSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });

export function gapReport(db: SqliteDatabase, root: string, limit = 300): GapReport {
  const prefix = repoPrefix(root);
  const rows = db
    .prepare('SELECT commit_sha, retro FROM changes WHERE commit_sha IS NOT NULL')
    .all() as Array<{ commit_sha: string; retro: number | null }>;
  // 账本里存的是短 sha（7 位），git log 给的是全长：按前缀双向认，否则一条都算不上
  const declared = rows.filter((r) => Number(r.retro ?? 0) !== 1).map((r) => r.commit_sha.toLowerCase());
  const adopted = rows.filter((r) => Number(r.retro ?? 0) === 1).map((r) => r.commit_sha.toLowerCase());
  const hit = (list: string[], sha: string) => list.some((k) => sha.startsWith(k) || k.startsWith(sha));

  const log = git(root, ['log', `-n${limit}`, '--format=@@%H|%cI|%s', '--name-only']).stdout ?? '';
  const commits: GapCommit[] = [];
  let cur: GapCommit | null = null;
  for (const line of log.split(/\r?\n/)) {
    if (line.startsWith('@@')) {
      if (cur) commits.push(cur);
      const [sha, at, ...rest] = line.slice(2).split('|');
      cur = { sha: sha!, at: at!, subject: rest.join('|'), files: 0, codeFiles: [] };
      continue;
    }
    if (!cur || !line.trim()) continue;
    // 只看本项目的文件：父仓里别人目录的提交不该算这条账的缺口
    if (prefix && !line.startsWith(prefix)) continue;
    cur.files += 1;
    if (CODE_EXT.test(line)) cur.codeFiles.push(line.slice(prefix.length));
  }
  if (cur) commits.push(cur);
  // 一条没碰本项目文件的提交不是"这个项目的改动"，别算进分母
  const mine = commits.filter((c) => c.files > 0);

  const dec = mine.filter((c) => hit(declared, c.sha)).length;
  const ado = mine.filter((c) => !hit(declared, c.sha) && hit(adopted, c.sha)).length;
  const missing = mine.filter((c) => !hit(declared, c.sha) && !hit(adopted, c.sha));
  const codeAll = missing.filter((c) => c.codeFiles.length);
  return {
    total: mine.length,
    declared: dec,
    adopted: ado,
    missing: missing.length,
    harmless: missing.length - codeAll.length,
    codeCount: codeAll.length,
    // 页面时间线要用：给足 60 条，命令行只打前 20
    code: codeAll.slice(0, 60),
  };
}

export function renderGaps(r: GapReport): string {
  const L: string[] = [];
  L.push(
    `提交入账 ${r.declared + r.adopted} / ${r.total}（声明 ${r.declared} · 追认 ${r.adopted}）` +
      (r.missing ? `——缺 ${r.missing}` : '——没有缺口'),
  );
  L.push('追认 ≠ 声明：追认只有实测，事后补不上"原来是什么逻辑"。');
  if (!r.missing) return L.join('\n');
  L.push(`其中 ${r.harmless} 条只动文档/配置，不用管`);
  if (!r.codeCount) {
    L.push('动过代码却缺账的：没有');
    return L.join('\n');
  }
  L.push(`动过代码却缺账 ${r.codeCount} 条（最近的先）——这些改动没有纸面，也就没有"原来是什么逻辑"：`);
  for (const c of r.code) {
    L.push(`  ${c.sha.slice(0, 8)} ${c.at.slice(0, 10)} ${c.subject.slice(0, 46)}`);
    L.push(`       ${c.codeFiles.length} 个代码文件：${c.codeFiles.slice(0, 4).join(', ')}${c.codeFiles.length > 4 ? ` 等 ${c.codeFiles.length} 个` : ''}`);
  }
  return L.join('\n');
}
