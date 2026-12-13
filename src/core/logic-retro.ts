/**
 * 追认单（step9）：事后反查出一段改动没走逻辑 diff，给它补一条**只有实测、没有声明**的账。
 *
 * 三条边界，写死在代码里，免得以后自己想偷懒：
 *   1. 不写故事、不写断言。事后写的"原来是什么逻辑"是照代码倒推的，是追认不是声明；
 *      给它编纸面，等于让"事后诸葛亮"合法化。
 *   2. 结论永远是「要看一眼」。没有声明就没有验收，`audit` 对 retro 一律不给 ok。
 *   3. 越界不判。声明空着的时候 `outOfScope` 全是 false——那不是"没越界"，是"没法判"，
 *      页面必须显示"未判定"，不许显示"越界 0"。
 *
 * 它唯一的价值：把"这段代码当时没记账"变成一条看得见、点得开、可以逐单元读的记录。
 */

import type { SqliteDatabase } from '../store/sqlite.js';
import { peekCommit } from './logic-peek.js';
import { saveScopeReport, scopeReport } from './logic-diff.js';

export interface RetroResult {
  ok: boolean;
  id?: number;
  hint?: string;
  units?: number;
  files?: number;
  sha?: string;
}

const nowIso = (): string => new Date().toISOString();

export function adoptCommit(db: SqliteDatabase, root: string, sha: string, intent?: string): RetroResult {
  const pk = peekCommit(db, root, sha);
  if ('error' in pk) return { ok: false, hint: pk.error };

  // 已经有账（哪怕只存了短 sha）就别重复记：一条提交只该有一条账
  const byPrefix = (
    db.prepare("SELECT id, commit_sha, retro FROM changes WHERE commit_sha IS NOT NULL AND ? LIKE commit_sha || '%'").all(pk.sha) as Array<{
      id: number;
      commit_sha: string;
      retro: number;
    }>
  )[0];
  if (byPrefix) {
    return { ok: false, hint: `这条提交已经有账（C-${byPrefix.id}${byPrefix.retro ? '，追认单' : ''}），不重复记` };
  }

  const at = nowIso();
  const summary = `${pk.totals.files} 文件 · ${pk.totals.units} 单元 +${pk.totals.added} −${pk.totals.removed}（事后反查补记，没有声明）`;
  const info = db
    .prepare("INSERT INTO changes (at, source, intent, summary, status, base_commit, commit_sha, retro) VALUES (?, 'retro', ?, ?, 'applied', ?, ?, 1)")
    .run(at, intent?.trim() || pk.subject || `追认 ${pk.sha.slice(0, 8)}`, summary, pk.base, pk.sha);
  const id = Number(info.lastInsertRowid);

  // 声明空着 → 不判越界；只把单元照实落下来（这是 git 给的证据，不是回忆）
  const units = pk.units.map((u) => ({
    path: u.path,
    name: u.unit,
    eid: null,
    kind: u.kind as never,
    start: 0,
    end: 0,
    added: u.added,
    removed: u.removed,
    why: u.why,
  }));
  const report = scopeReport(db, units as never, { touch: [], notTouch: [] }, pk.base, pk.sha);
  saveScopeReport(db, id, report, pk.sha);
  // base_commit 存父提交的真实 sha：存 `xxx^` 会让页面显示"基准 = 自己"
  db.prepare('UPDATE changes SET scope_stat = ?, base_commit = ? WHERE id = ?').run(
    JSON.stringify({ ...report.stat, retro: 1, judged: 0 }),
    pk.parent,
    id,
  );
  return { ok: true, id, units: pk.totals.units, files: pk.totals.files, sha: pk.sha };
}
