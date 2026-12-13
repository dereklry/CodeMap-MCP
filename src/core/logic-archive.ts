/**
 * 归档（step6）：把"回审过关的改动"一次提交掉，账本记下 sha。
 *
 * 为什么要有这一步：人的活到"看逻辑 diff、点头"就结束了，剩下的应该是机械动作。
 * 但这个机械动作不能由 AI 口头宣布"好了"——先跑回审，`blocked` 就拦下来。
 * 允许 `review` 通过（未声明变化是常态），但必须打印出来，不装作没事。
 */

import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { SqliteDatabase } from '../store/sqlite.js';
import type { ChangeRow } from './logic.js';
import { auditChange } from './logic-audit.js';
import { repoPrefix } from './logic-diff.js';
import { ledgerRelPath, writeLedgerJson } from './logic-ledger-json.js';

export interface ArchiveResult {
  ok: boolean;
  reason?: string;
  hint?: string;
  sha?: string;
  files?: string[];
  message?: string;
  audit?: ReturnType<typeof auditChange>;
}

const git = (root: string, args: string[], input?: string) =>
  spawnSync('git', args, { cwd: root, encoding: 'utf8', input, maxBuffer: 32 * 1024 * 1024 });

/** 提交说明：以纸面为准，不让人从代码里反推这次改了什么 */
function buildMessage(ch: ChangeRow, audit: ReturnType<typeof auditChange>): string {
  const head = `C-${ch.id} ${ch.intent ?? '（无意图）'}`;
  const stories = ch.stories.length
    ? ch.stories.map((s) => `- ${s.key} ${s.title}${s.claim ? `：${s.claim}` : ''}`)
    : ['- （整单，未拆故事）'];
  const t = audit.totals;
  const tail = `回审：兑现 ${t.kept} · 落空 ${t.missed} · 无法判定 ${t.unknown} ｜ 未声明变化 ${t.unclaimed}`;
  return [head, '', ...stories, '', tail, '', '（由 codemap logic archive 依纸面生成）'].join('\n');
}

export function archiveChange(
  db: SqliteDatabase,
  root: string,
  ch: ChangeRow,
  opts: { dryRun?: boolean; message?: string } = {},
): ArchiveResult {
  if (ch.retro) {
    return { ok: false, reason: 'retro', hint: '这是追认单：改动早于记账，没有声明可供验收，不能当归档依据' };
  }
  if (!ch.hasPlan) return { ok: false, reason: 'no_paper', hint: '这条账没有纸面：先 codemap logic plan …' };
  if (!ch.confirmedAt) {
    return { ok: false, reason: 'unsigned', hint: '纸面没签字（draft）：先 codemap logic confirm <C-号>，再归档' };
  }

  const audit = auditChange(db, root, ch);
  if (audit.verdict === 'blocked') {
    return { ok: false, reason: 'blocked', hint: `回审没过：${audit.reason}。先把落空/撞不动处理掉，或承认它、改纸面重签`, audit };
  }

  const files = [...new Set(ch.units.map((u) => u.path))].filter((p) => existsSync(join(root, p)));
  if (!files.length) return { ok: false, reason: 'no_files', hint: '这条账没有任何落在磁盘上的文件', audit };

  const prefix = repoPrefix(root);
  // 逻辑 diff 的外发件跟着同一条提交走：代码到哪，账就到哪。dry-run 只预览，不落文件
  const rel = [...files.map((f) => `${prefix}${f}`), `${prefix}${ledgerRelPath(ch.id)}`];
  const message = opts.message ?? buildMessage(ch, audit);

  if (opts.dryRun) return { ok: true, files: rel, message, audit };

  const led = writeLedgerJson(db, root, ch, { audit });
  if (!led.ok) return { ok: false, reason: 'ledger_json_failed', hint: `写账本 JSON 失败：${led.hint}`, audit };

  // 只 add 这条账实测到的文件：绝不 git add .（父仓里可能有别人的未提交改动）
  // 注意：rel 带仓库前缀，git 就得在仓库根跑，否则会拼成 dsh-CodeMap-MCP/dsh-CodeMap-MCP/…
  const top = (git(root, ['rev-parse', '--show-toplevel']).stdout ?? '').trim() || root;
  const added = git(top, ['add', '--', ...rel]);
  if (added.status !== 0) return { ok: false, reason: 'git_add_failed', hint: (added.stderr || '').trim(), audit };

  const staged = (git(top, ['diff', '--cached', '--name-only']).stdout ?? '').trim();
  if (!staged) {
    return { ok: false, reason: 'nothing_staged', hint: '这些文件没有可提交的改动（可能已经提交过了）', audit };
  }

  const commit = git(top, ['commit', '-F', '-'], message);
  if (commit.status !== 0) {
    return { ok: false, reason: 'git_commit_failed', hint: (commit.stderr || commit.stdout || '').trim(), audit };
  }
  const sha = (git(top, ['rev-parse', 'HEAD']).stdout ?? '').trim();
  db.prepare("UPDATE changes SET commit_sha = ?, status = 'applied' WHERE id = ?").run(sha, ch.id);
  return { ok: true, sha, files: rel, message, audit };
}

export function renderArchive(r: ArchiveResult): string {
  if (!r.ok) return `归档停了：${r.hint ?? r.reason}`;
  const L: string[] = [];
  const t = r.audit!.totals;
  L.push(`归档：${r.files!.length} 个文件 ｜ 回审 ${t.kept} 兑现 / ${t.missed} 落空 / ${t.unclaimed} 未声明`);
  for (const f of r.files!) L.push(`  ${f}`);
  if (r.sha) L.push(`✔ 已提交 ${r.sha.slice(0, 8)}`);
  else L.push('（--dry-run：没有提交）');
  L.push('——');
  L.push(r.message!);
  return L.join('\n');
}
