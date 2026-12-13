/**
 * 提交闸（step11）：有代码要提交，账本里就必须有一条**对得上的**变更单。
 *
 * 为什么要有闸：AI 的默认行为是"写完码就 commit"，逻辑 diff 永远排在后面。
 * 光靠自觉，结果是 180 条提交里只有 5 条有账（见 `logic gaps`）。闸不看自觉，只看事实：
 *
 *   事实 1：这次提交的代码文件，账本里有没有一条变更单把它们覆盖住；
 *   事实 2：那条单子的 base 是不是就是当前 HEAD（否则它核的是别的区间）。
 *
 * 两条都满足才放行。没满足就必须当场补：
 *   - 纸面按对话写（`--late` 标"提交时补记"），人点头，`logic diff --staged --apply`；
 *   - 或者承认"这次只改文档/配置"，闸自动放行（非代码文件不算）。
 *
 * 闸只拦"dsh-CodeMap-MCP 目录下的提交"，同仓库其他目录不受影响（见 pre-commit 脚本）。
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { SqliteDatabase } from '../store/sqlite.js';

export type GateReason = 'covered' | 'docs_only' | 'empty' | 'no_record' | 'not_git';

export interface GateReport {
  ok: boolean;
  reason: GateReason;
  /** 这次提交涉及的代码文件（项目内相对路径） */
  code: string[];
  /** 账本里对得上的那条（covered 才有） */
  changeId?: number;
  late?: boolean;
  hint: string;
}

const CODE_EXT = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.py', '.html', '.htm'];
const isCode = (p: string): boolean => CODE_EXT.some((x) => p.toLowerCase().endsWith(x));

function git(root: string, args: string[]): { ok: boolean; out: string } {
  const r = spawnSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  return { ok: r.status === 0, out: (r.stdout ?? '').trim() };
}

/** 暂存区里的文件（相对项目根）。用 `--name-only`，不要 untracked：没 add 的不算这次提交 */
export function stagedPaths(root: string): string[] {
  const prefix = git(root, ['rev-parse', '--show-prefix']).out.replace(/\/$/, '');
  const raw = git(root, ['diff', '--cached', '--name-only', '--diff-filter=ACMR']);
  if (!raw.ok) return [];
  return raw.out
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean)
    .filter((p) => (prefix ? p.startsWith(prefix + '/') : true))
    .map((p) => (prefix ? p.slice(prefix.length + 1) : p));
}

/** 当前 HEAD 的全 sha（根提交返回 ''）。 */
function headSha(root: string): string {
  return git(root, ['rev-parse', '--verify', 'HEAD']).out;
}

const isPrefix = (a: string, b: string): boolean => !!a && !!b && (a.startsWith(b) || b.startsWith(a));

/**
 * 判定：暂存区里的代码，是否被一条"base 就是当前 HEAD、且还没归档"的变更单覆盖。
 * 覆盖＝那条单的实测单元里，出现了这次要提交的每个代码文件。
 */
export function gateStaged(db: SqliteDatabase, root: string): GateReport {
  const inside = git(root, ['rev-parse', '--is-inside-work-tree']);
  if (!inside.ok) return { ok: true, reason: 'not_git', code: [], hint: '不在 git 仓库里：没有提交可拦' };

  const staged = stagedPaths(root);
  if (!staged.length) return { ok: true, reason: 'empty', code: [], hint: '暂存区是空的：没有东西要提交' };
  const code = staged.filter(isCode);
  if (!code.length) {
    return { ok: true, reason: 'docs_only', code: [], hint: '这次没有代码文件（只动文档/配置），不需要逻辑 diff' };
  }

  const head = headSha(root);
  const rows = db
    .prepare(
      `SELECT id, base_commit, late FROM changes
       WHERE commit_sha IS NULL AND status IN ('draft','confirmed','applied')
       ORDER BY id DESC`,
    )
    .all() as Array<{ id: number; base_commit: string | null; late: number | null }>;

  const unitPaths = db.prepare('SELECT DISTINCT path FROM change_units WHERE change_id = ?');
  for (const r of rows) {
    // base 必须对得上当前 HEAD：否则这条单核的是另一段区间，拿它放行等于没核
    if (r.base_commit && head && !isPrefix(r.base_commit, head)) continue;
    const paths = new Set((unitPaths.all(r.id) as Array<{ path: string }>).map((x) => x.path));
    if (!paths.size) continue;
    if (code.every((f) => paths.has(f))) {
      return {
        ok: true,
        reason: 'covered',
        code,
        changeId: r.id,
        late: Number(r.late ?? 0) === 1,
        hint: `由 C-${r.id} 覆盖${Number(r.late ?? 0) === 1 ? '（提交时补记）' : ''}`,
      };
    }
  }

  return {
    ok: false,
    reason: 'no_record',
    code,
    hint:
      `这次提交有 ${code.length} 个代码文件，账本里没有对得上的变更单：\n` +
      code.map((f) => `  · ${f}`).join('\n') +
      `\n\n提交前二选一：\n` +
      `  A. 现补逻辑 diff（纸面照**对话里的需求**写，不是照代码倒推）：\n` +
      `       codemap logic plan --paper <纸面.json> --base HEAD --late\n` +
      `       codemap logic confirm <C-号>\n` +
      `       codemap logic diff --change <C-号> --staged --apply\n` +
      `       codemap logic audit --change <C-号>\n` +
      `  B. 这次确实只改文档/配置：不用建单（非代码文件闸自动放行）\n` +
      `\n确实要跳过：SKIP_LOGIC_GATE=1 git commit …（会在账上留下"没走闸"的一次提交，gaps 会数出来）`,
  };
}

/** pre-commit 脚本内容：只拦本目录，别的目录原样放行。 */
export const HOOK_MARK = '# >>> codemap logic gate (dsh-CodeMap-MCP) >>>';
export const HOOK_END = '# <<< codemap logic gate <<<';

export function hookScript(projectRel: string): string {
  const rel = projectRel.replace(/\\/g, '/').replace(/\/$/, '');
  const guard = rel
    ? `staged=$(git diff --cached --name-only --diff-filter=ACMR)
case "$staged" in
  *"${rel}/"*) ;;
  *) exit 0 ;;
esac
top=$(git rev-parse --show-toplevel) || exit 0
cd "$top/${rel}" || exit 0`
    : `top=$(git rev-parse --show-toplevel) || exit 0
cd "$top" || exit 0`;
  return `#!/bin/sh
${HOOK_MARK}
# 只拦 ${rel || '本仓库'} 下的提交；别的目录一律放行
[ -n "$SKIP_LOGIC_GATE" ] && exit 0
${guard}
[ -f dist/cli.js ] || { echo "codemap: dist/cli.js 不存在，先 npm run build" >&2; exit 1; }
node dist/cli.js logic gate --staged || exit 1
exit 0
${HOOK_END}
`;
}

/** 装/更新 pre-commit 钩子。已有别的钩子就接在它前面（先过逻辑闸，再跑原逻辑）。 */
export function installHook(root: string): { ok: boolean; path: string; hint: string } {
  const prefix = git(root, ['rev-parse', '--show-prefix']).out.replace(/\/$/, '');
  const gitDirRaw = git(root, ['rev-parse', '--git-dir']).out;
  if (!gitDirRaw) return { ok: false, path: '', hint: '不在 git 仓库里，装不了钩子' };
  const gitDir = path.isAbsolute(gitDirRaw) ? gitDirRaw : path.join(root, gitDirRaw);
  const hooksDir = path.join(gitDir, 'hooks');
  const target = path.join(hooksDir, 'pre-commit');
  const body = hookScript(prefix);
  const shebang = '#!/bin/sh';
  // 块内不含 shebang：拼装时只留一份，否则重复安装会叠出两个 #!/bin/sh
  const core = body.slice(body.indexOf('\n') + 1);

  let next = `${shebang}\n${core}`;
  if (existsSync(target)) {
    const old = readFileSync(target, 'utf8').replace(/\r\n/g, '\n');
    if (old.includes(HOOK_MARK) && old.includes(HOOK_END)) {
      // 已经是我们的块：只换块内，别碰块外内容
      const start = old.indexOf(HOOK_MARK);
      const end = old.indexOf(HOOK_END) + HOOK_END.length;
      next = old.slice(0, start) + core.trimEnd() + old.slice(end);
    } else {
      const rest = old.startsWith('#!') ? old.slice(old.indexOf('\n') + 1) : old;
      next = `${shebang}\n${core.trimEnd()}\n\n# ---- 原有钩子（照旧执行）----\n${rest}`;
    }
  }
  mkdirSync(hooksDir, { recursive: true });
  writeFileSync(target, next.endsWith('\n') ? next : next + '\n', 'utf8');
  return { ok: true, path: target, hint: `已装：${target}（只拦 ${prefix || '仓库根'}）` };
}
