/**
 * 逻辑 diff 机械层（step2）：**git diff 的行 → 逻辑单元 → 越界**。
 *
 * 三件事全部确定性，不调模型：
 *   ① `parseUnifiedDiff`：只读 `--unified=0 -M` 的输出，拿到"每个文件改了哪几行"；
 *   ② `diffUnits`：行区间 ∩ `code_locations` 区间 ＝ 被改的逻辑单元；落到空隙的归 `file-level`（不丢行）；
 *   ③ `scopeReport`：**越界 = 实测单元 − 声明单元**（集合减法），并把"声明不动却动了"单列。
 *
 * 已知边界（宁缺毋滥，别猜）：
 *   - 删除只能按**名称级**判（base 里有声明、现索引没有），拿不到行数；
 *   - 移动靠"去空白后整段原文在另一侧出现过"，判不出来的不硬判；
 *   - 索引过期时行区间会错位——CLI 会先比 mtime/indexed_at 并告警，不静默。
 */

import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import type { SqliteDatabase } from '../store/sqlite.js';
import { nowIso } from '../store/db.js';

export type FileStatus = 'modified' | 'added' | 'deleted' | 'renamed' | 'binary';
export type UnitKind = 'modified' | 'added' | 'deleted' | 'moved' | 'renamed' | 'comment-only' | 'file-level' | 'non-code';

export interface HunkLine {
  op: '+' | '-' | ' ';
  text: string;
}

export interface Hunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: HunkLine[];
}

export interface DiffFile {
  /** 新侧路径（相对**项目根**；项目外的保留相对仓库根的路径并置 outside） */
  path: string;
  /** 旧侧路径（重命名/删除时不同） */
  oldPath: string | null;
  status: FileStatus;
  /** 这个文件不在本项目根下（改了别的目录，照样要报出来） */
  outside: boolean;
  hunks: Hunk[];
}

export interface UnitHit {
  path: string;
  /** 符号名；`null`＝文件级（模块级代码、注释区、索引没覆盖的文件） */
  name: string | null;
  eid: number | null;
  kind: UnitKind;
  start: number;
  end: number;
  added: number;
  removed: number;
  /** 为什么这么判（给人看的，一句话） */
  why: string | null;
}

export interface UnitVerdict extends UnitHit {
  outOfScope: boolean;
  inNotTouch: boolean;
}

export interface ScopeReport {
  units: UnitVerdict[];
  stat: Record<string, number>;
  declaredUntouched: string[];
  unresolvedDeclared: string[];
  staleFiles: string[];
  /** 项目外（同仓库其他目录）的改动文件数：默认不计入账本，但要报出来 */
  outOfRepo: number;
  base: string;
  head: string;
}

const DIFF_ARGS = ['--unified=0', '-M', '--no-color', '--src-prefix=a/', '--dst-prefix=b/', '--no-ext-diff'];

function runGit(root: string, args: string[]): string {
  const r = spawnSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 128 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} 失败：${(r.stderr || '').trim().slice(0, 400)}`);
  return r.stdout ?? '';
}

/** 取一段 diff 原文＋解析结果。`base` 为空＝HEAD；`head` 为空＝工作区。 */
/**
 * 未跟踪的新文件（`??`）不在 `git diff` 里 —— 新增整个模块最难被声明覆盖，
 * 恰恰最容易被漏掉。这里把它们的每一行都当成 `+`（读不出正文/二进制就跳过，不编行数）。
 * 只在 head＝工作区时成立（比的是 commit..commit 时，未跟踪文件不属于那段历史）。
 */
export function untrackedFiles(root: string): DiffFile[] {
  let raw = '';
  try {
    raw = runGit(root, ['ls-files', '--others', '--exclude-standard', '-z']);
  } catch {
    return [];
  }
  const out: DiffFile[] = [];
  for (const rel of raw.split('\0')) {
    if (!rel) continue;
    let text: string;
    try {
      const buf = readFileSync(path.join(root, rel));
      if (buf.includes(0)) continue; // 二进制不入账
      text = buf.toString('utf8');
    } catch {
      continue;
    }
    const lines = text.split(/\r?\n/);
    if (lines.length && lines[lines.length - 1] === '') lines.pop();
    if (!lines.length) continue;
    out.push({
      path: rel.replace(/\\/g, '/'),
      oldPath: null,
      status: 'added',
      outside: false,
      hunks: [
        {
          oldStart: 0,
          oldLines: 0,
          newStart: 1,
          newLines: lines.length,
          lines: lines.map((t) => ({ op: '+' as const, text: t })),
        },
      ],
    });
  }
  return out;
}

export function gitDiff(
  root: string,
  opt: { base?: string; head?: string; staged?: boolean } = {},
): { raw: string; files: DiffFile[]; base: string; head: string } {
  const base = opt.base?.trim() || 'HEAD';
  const head = opt.head?.trim() || '';
  const args = ['diff', ...DIFF_ARGS];
  if (opt.staged) args.push('--cached');
  if (head) args.push(`${base}..${head}`);
  else args.push(base);
  const raw = runGit(root, args);
  const tracked = normalizePaths(parseUnifiedDiff(raw), repoPrefix(root));
  // 新文件只在"比工作区"时补；ls-files 给的是相对项目根的路径，不再过前缀归一
  const fresh = head ? [] : untrackedFiles(root).filter((u) => !tracked.some((t) => t.path === u.path));
  return { raw, files: [...tracked, ...fresh], base, head: head || '工作区' };
}

export const gitDiffText = gitDiff;

export function gitShow(root: string, ref: string, relPath: string): string | null {
  const r = spawnSync('git', ['show', `${ref}:${relPath}`], { cwd: root, encoding: 'utf8', maxBuffer: 128 * 1024 * 1024 });
  if (r.status !== 0) return null;
  return r.stdout ?? null;
}

/** 解析 `git diff --unified=0 -M` 的输出。只认这个形状，别的形状不猜。 */
export function parseUnifiedDiff(raw: string): DiffFile[] {
  const files: DiffFile[] = [];
  let cur: DiffFile | null = null;
  let hunk: Hunk | null = null;
  for (const line of raw.split(/\r?\n/)) {
    if (line.startsWith('diff --git ')) {
      const m = /^diff --git a\/(.+) b\/(.+)$/.exec(line);
      cur = { path: m ? m[2]! : '', oldPath: m ? m[1]! : null, status: 'modified', outside: false, hunks: [] };
      files.push(cur);
      hunk = null;
      continue;
    }
    if (!cur) continue;
    if (line.startsWith('new file mode')) {
      cur.status = 'added';
      continue;
    }
    if (line.startsWith('deleted file mode')) {
      cur.status = 'deleted';
      continue;
    }
    if (line.startsWith('rename from ')) {
      cur.oldPath = line.slice('rename from '.length).trim();
      cur.status = 'renamed';
      continue;
    }
    if (line.startsWith('rename to ')) {
      cur.path = line.slice('rename to '.length).trim();
      cur.status = 'renamed';
      continue;
    }
    if (line.startsWith('Binary files') || line.startsWith('GIT binary patch')) {
      cur.status = 'binary';
      continue;
    }
    // 文件头只在第一个 hunk 之前出现；hunk 内的 `--- ` 是「删掉一行以 -- 开头的内容」，不能当表头
    if (!cur.hunks.length && line.startsWith('--- ')) {
      const p = unquoteGitPath(line.slice(4).trim());
      if (p !== '/dev/null') cur.oldPath = p.replace(/^a\//, '');
      continue;
    }
    if (!cur.hunks.length && line.startsWith('+++ ')) {
      const p = unquoteGitPath(line.slice(4).trim());
      if (p !== '/dev/null') cur.path = p.replace(/^b\//, '');
      continue;
    }
    const hm = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (hm) {
      hunk = {
        oldStart: Number(hm[1]),
        oldLines: hm[2] === undefined ? 1 : Number(hm[2]),
        newStart: Number(hm[3]),
        newLines: hm[4] === undefined ? 1 : Number(hm[4]),
        lines: [],
      };
      cur.hunks.push(hunk);
      continue;
    }
    if (!hunk) continue;
    if (line.startsWith('+')) hunk.lines.push({ op: '+', text: line.slice(1) });
    else if (line.startsWith('-')) hunk.lines.push({ op: '-', text: line.slice(1) });
    else if (line.startsWith(' ')) hunk.lines.push({ op: ' ', text: line.slice(1) });
  }
  return files.filter((f) => f.path);
}

const COMMENT_PREFIX = ['//', '/*', '*', '#', '<!--', '-->', '"""', "'''", '--'];

function isCommentLine(text: string): boolean {
  const t = text.trim();
  if (!t) return true;
  return COMMENT_PREFIX.some((p) => t.startsWith(p));
}

/** git 会把非 ASCII 路径写成 C 风格的 "b/docs/\345\217\230.md"，先还原再比。 */
export function unquoteGitPath(raw: string): string {
  const p = raw.trim();
  if (!(p.startsWith('"') && p.endsWith('"'))) return p;
  const inner = p.slice(1, -1);
  const bytes: number[] = [];
  const esc: Record<string, number> = { n: 10, t: 9, r: 13, '"': 34, '\\': 92, a: 7, b: 8, f: 12, v: 11 };
  for (let i = 0; i < inner.length; i++) {
    const c = inner[i]!;
    if (c !== '\\') {
      bytes.push(...Buffer.from(c, 'utf8'));
      continue;
    }
    const n = inner[i + 1];
    if (n === undefined) break;
    if (/[0-7]/.test(n)) {
      bytes.push(parseInt(inner.slice(i + 1, i + 4), 8));
      i += 3;
      continue;
    }
    bytes.push(esc[n] ?? n.charCodeAt(0));
    i++;
  }
  return Buffer.from(bytes).toString('utf8');
}

/** 本项目相对 git 仓库根的前缀（仓库根是 D:\DSH-workspace 时＝`dsh-CodeMap-MCP/`）。 */
export function repoPrefix(root: string): string {
  try {
    const top = runGit(root, ['rev-parse', '--show-toplevel']).trim();
    const rel = path.relative(top, root).replace(/\\/g, '/');
    return rel && rel !== '.' ? `${rel}/` : '';
  } catch {
    return '';
  }
}

/** diff 里的路径→项目相对；项目外的保留原路径并标 outside（改了别处也要看得见）。 */
export function normalizePaths(files: DiffFile[], prefix: string): DiffFile[] {
  if (!prefix) return files;
  const strip = (p: string | null): { p: string | null; outside: boolean } => {
    if (!p) return { p, outside: false };
    if (p.startsWith(prefix)) return { p: p.slice(prefix.length), outside: false };
    return { p, outside: true };
  };
  return files.map((f) => {
    const a = strip(f.path);
    const b = strip(f.oldPath);
    return { ...f, path: a.p ?? f.path, oldPath: b.p, outside: a.outside };
  });
}


/**
 * 声明名（只认**顶格**的声明）。缩进的 `const i = …` 是函数内局部量，不是符号——
 * 早期版本不限制缩进，导致一次 diff 冒出上百个"被删除"的假符号。
 * 方法/箭头函数里的名字认不出，这是已知边界，不硬猜。
 */
const DECL_RE = /^(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:async\s+)?(?:function\*?|class|interface|type|enum|const|let|var|def|struct)\s+([A-Za-z_$][\w$]*)/;

function declaredNames(text: string): Set<string> {
  const out = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    const m = DECL_RE.exec(line);
    if (m && m[1]) out.add(m[1]);
  }
  return out;
}

const norm = (s: string): string => s.replace(/\s+/g, '');

interface LocRow {
  eid: number;
  start_line: number;
  end_line: number;
  module_eid: number | null;
  body_hash: string | null;
}

/** 行 → 单元。返回的单元里 `file-level` 用于承接"改在了函数之间"的行，绝不丢行。 */
export function diffUnits(db: SqliteDatabase, root: string, files: DiffFile[], base: string): UnitHit[] {
  const out: UnitHit[] = [];
  const locStmt = db.prepare(
    'SELECT eid, start_line, end_line, module_eid, body_hash FROM code_locations WHERE path = ? ORDER BY start_line',
  );
  const nameOf = db.prepare('SELECT name FROM elements WHERE eid = ?');

  for (const f of files) {
    if (f.status === 'binary') continue;

    // ---- 非代码文件：不抽取逻辑，也不装成单元 ----
    // `.md`/`.json` 里没有函数和分支，硬拿整份文件算六格只会得到"无早退、无依赖"这种假结论。
    // 记一条 `non-code` 是为了两件事：归档时知道要 add 它、页面上能把"这次还动了几个文件"说清。
    if (!EXTRACTABLE.has(path.extname(f.path).toLowerCase())) {
      const add = f.hunks.reduce((n, h) => n + h.lines.filter((l) => l.op === '+').length, 0);
      const del = f.hunks.reduce((n, h) => n + h.lines.filter((l) => l.op === '-').length, 0);
      out.push({
        path: f.path,
        name: null,
        eid: null,
        kind: 'non-code',
        start: 0,
        end: 0,
        added: add,
        removed: del,
        why: `非代码文件（${path.extname(f.path) || '无后缀'}）：不计逻辑单元`,
      });
      continue;
    }

    // ---- 项目外的文件：不猜单元，整份记一条，绝不静默丢掉 ----
    if (f.outside) {
      const add = f.hunks.reduce((n, h) => n + h.lines.filter((l) => l.op === '+').length, 0);
      const del = f.hunks.reduce((n, h) => n + h.lines.filter((l) => l.op === '-').length, 0);
      out.push({
        path: f.path,
        name: null,
        eid: null,
        kind: 'file-level',
        start: 0,
        end: 0,
        added: add,
        removed: del,
        why: '本项目之外的文件（仓库里别的目录）',
      });
      continue;
    }

    const baseText = f.status === 'added' ? null : gitShow(root, base, f.oldPath ?? f.path);
    const locs = (f.status === 'deleted' ? [] : (locStmt.all(f.path) as LocRow[])) ?? [];

    // 每个 hunk 的增删行（新侧行号 / 旧侧行号）
    for (const h of f.hunks) {
      const addedLines: number[] = [];
      const removedCount = h.lines.filter((l) => l.op === '-').length;
      const allText = h.lines.filter((l) => l.op !== ' ').map((l) => l.text);
      const commentOnly = allText.length > 0 && allText.every(isCommentLine);
      let nl = h.newStart;
      for (const l of h.lines) {
        if (l.op === '+') {
          addedLines.push(nl);
          nl++;
        } else if (l.op === ' ') {
          nl++;
        }
      }
      const kind0: UnitKind =
        commentOnly ? 'comment-only' : f.status === 'added' ? 'added' : f.status === 'renamed' ? 'renamed' : 'modified';

      // 逐行找归属（嵌套取最内层）。整文件重写是一整个 hunk，只按 hunk 取一个单元会把
      // 400 行新文件全算到一个小函数头上 —— 必须按行拆到各自的符号。
      const pickLoc = (line: number): LocRow | null => {
        let best: LocRow | null = null;
        for (const l of locs) {
          if (line < Number(l.start_line) || line > Number(l.end_line)) continue;
          if (!best || Number(l.end_line) - Number(l.start_line) < Number(best.end_line) - Number(best.start_line)) best = l;
        }
        return best;
      };
      const groups = new Map<string, { loc: LocRow | null; added: number; removed: number; first: number; last: number }>();
      const bump = (loc: LocRow | null, key: string, field: 'added' | 'removed', line: number): void => {
        const g = groups.get(key) ?? { loc, added: 0, removed: 0, first: line, last: line };
        g[field]++;
        g.first = Math.min(g.first, line || g.first);
        g.last = Math.max(g.last, line);
        groups.set(key, g);
      };
      for (const n of addedLines) {
        const l = pickLoc(n);
        bump(l, l ? `e${l.eid}` : 'file', 'added', n);
      }
      if (removedCount) {
        const l = pickLoc(h.newStart);
        bump(l, l ? `e${l.eid}` : 'file', 'removed', h.newStart);
      }

      for (const [key, g] of groups) {
        if (!g.loc) {
          // 改在函数之间 / 文件不在抽取范围 / 整份新增 → 文件级，不丢行，但要说清是哪一种
          const ext = path.extname(f.path).toLowerCase();
          const why = commentOnly
            ? '只动注释/文档串'
            : f.status === 'added'
              ? '新增文件（整份记文件级）'
              : EXTRACTABLE.has(ext)
                ? '改在函数之间（不落在任何符号区间内）'
                : `不在抽取范围（${ext || '无后缀'} 不抽取，只能记文件级）`;
          out.push({
            path: f.path,
            name: null,
            eid: null,
            kind: commentOnly ? 'comment-only' : f.status === 'deleted' ? 'deleted' : 'file-level',
            start: g.first,
            end: Math.max(g.first, g.last),
            added: g.added,
            removed: g.removed,
            why,
          });
          continue;
        }
        const name = (nameOf.get(g.loc.eid) as { name: string } | undefined)?.name ?? null;
        out.push({
          path: f.path,
          name,
          eid: Number(g.loc.eid),
          kind: kind0,
          start: Number(g.loc.start_line),
          end: Number(g.loc.end_line),
          added: g.added,
          removed: g.removed,
          why: key === 'file' ? null : null,
        });
      }
    }

    // ---- 删除：base 有顶格声明、现索引没有（名称级，拿不到行数）----
    // 只在「索引确实覆盖了这个文件」时判，否则会把整文件符号全判成删除
    if (baseText && (f.status === 'deleted' || locs.length > 0)) {
      const nowNames = new Set(locs.map((l) => (nameOf.get(l.eid) as { name: string } | undefined)?.name ?? '').filter(Boolean));
      for (const nm of declaredNames(baseText)) {
        if (nowNames.has(nm)) continue;
        out.push({
          path: f.path,
          name: nm,
          eid: null,
          kind: 'deleted',
          start: 0,
          end: 0,
          added: 0,
          removed: 0,
          why: 'base 里有这个声明，现索引里没有（名称级判定，无行数）',
        });
      }
    }
  }

  // ---- 移动：整段原文（去空白）在 base 里还找得到，就不算"新增" ----
  const merged = mergeHits(out);
  for (const u of merged) {
    if (u.kind !== 'added' && u.kind !== 'file-level') continue;
    let seg = '';
    try {
      const lines = readFileSync(path.join(root, u.path), 'utf8').split(/\r?\n/);
      seg = lines.slice(Math.max(0, u.start - 1), u.end).join('\n');
    } catch {
      continue;
    }
    if (!seg.trim()) continue;
    const bt = gitShow(root, base, u.path);
    if (bt && norm(bt).includes(norm(seg))) {
      u.kind = 'moved';
      u.why = '整段原文在 base 里仍在（去空白比对）';
    }
  }
  return merged;
}

/** 同一单元被多个 hunk 命中时合并计数，别在报告里出现两次。
 *  键里**不含 kind**：同一个符号同时有"改代码"和"只改注释"两条时，那是同一处改动的两种说法，
 *  不是两处。合并时以非 `comment-only` 那条为主——否则列表报 71 单元、归组报 70，差的那一行永远说不清。 */
function mergeHits(hits: UnitHit[]): UnitHit[] {
  const map = new Map<string, UnitHit>();
  for (const h of hits) {
    const key = `${h.path}#${h.name ?? ''}`;
    const prev = map.get(key);
    if (!prev) {
      map.set(key, { ...h });
      continue;
    }
    prev.added += h.added;
    prev.removed += h.removed;
    prev.start = Math.min(prev.start, h.start);
    prev.end = Math.max(prev.end, h.end);
    if (prev.kind === 'comment-only' && h.kind !== 'comment-only') {
      prev.kind = h.kind;
      if (h.why) prev.why = h.why;
    }
  }
  return [...map.values()];
}

export type ScopeMatcher = (u: UnitHit) => boolean;

/** 声明 → 匹配器。模块名覆盖其下全部文件，`文件#符号` 只匹配那一个。解析不到的返回 null。 */
export function buildMatcher(db: SqliteDatabase, names: string[]): Array<{ name: string; match: ScopeMatcher | null }> {
  const moduleNames = new Set(
    (db.prepare("SELECT name FROM elements WHERE type = 'code_module' AND deleted_at IS NULL").all() as Array<{ name: string }>).map(
      (r) => r.name,
    ),
  );
  return names.map((raw) => {
    const name = raw.trim();
    if (!name) return { name, match: null };
    if (name.includes('#')) {
      const [p, s] = name.split('#', 2);
      if (!p || !s) return { name, match: null };
      return { name, match: (u: UnitHit) => u.path === p && u.name === s };
    }
    if (moduleNames.has(name)) {
      const prefix = name === '.' ? '' : `${name}/`;
      return { name, match: (u: UnitHit) => (name === '.' ? !u.path.includes('/') : u.path === name || u.path.startsWith(prefix)) };
    }
    return { name, match: (u: UnitHit) => u.path === name };
  });
}

export function scopeReport(
  db: SqliteDatabase,
  units: UnitHit[],
  declared: { touch: string[]; notTouch: string[] },
  base: string,
  head: string,
): ScopeReport {
  const touchMatchers = buildMatcher(db, declared.touch);
  const keepMatchers = buildMatcher(db, declared.notTouch);
  const any = (ms: Array<{ match: ScopeMatcher | null }>, u: UnitHit): boolean => ms.some((m) => m.match?.(u) ?? false);

  const verdicts: UnitVerdict[] = units.map((u) => ({
    ...u,
    // 非代码文件不进"越界"账：声明写的是逻辑，没写过的 md 不算"越了声明"
    outOfScope: u.kind !== 'non-code' && touchMatchers.length > 0 && !any(touchMatchers, u),
    inNotTouch: u.kind !== 'non-code' && any(keepMatchers, u),
  }));

  const unresolvable = [...touchMatchers, ...keepMatchers].filter((m) => !m.match).map((m) => m.name);
  const untouched = touchMatchers.filter((m) => m.match && !units.some((u) => m.match!(u))).map((m) => m.name);

  const stat = {
    files: new Set(verdicts.filter((u) => u.kind !== 'non-code').map((u) => u.path)).size,
    units: verdicts.filter((u) => u.kind !== 'non-code').length,
    add: verdicts.reduce((s, u) => s + u.added, 0),
    del: verdicts.reduce((s, u) => s + u.removed, 0),
    moved: verdicts.filter((u) => u.kind === 'moved').length,
    commentOnly: verdicts.filter((u) => u.kind === 'comment-only').length,
    fileLevel: verdicts.filter((u) => u.kind === 'file-level').length,
    nonCode: verdicts.filter((u) => u.kind === 'non-code').length,
    oos: verdicts.filter((u) => u.outOfScope && u.kind !== 'comment-only' && u.kind !== 'non-code').length,
    notTouchHit: verdicts.filter((u) => u.inNotTouch).length,
    declaredUntouched: untouched.length,
  };
  return {
    units: verdicts.sort((a, b) => Number(b.inNotTouch) - Number(a.inNotTouch) || Number(b.outOfScope) - Number(a.outOfScope)),
    stat,
    declaredUntouched: untouched,
    unresolvedDeclared: unresolvable,
    staleFiles: [],
    outOfRepo: 0,
    base,
    head,
  };
}

/** 把一次实测写进账本（`--apply` 才调用）。重复跑先清旧单元，避免叠加。 */
export function saveScopeReport(db: SqliteDatabase, changeId: number, report: ScopeReport, commitSha: string | null): void {
  const at = nowIso();
  db.prepare('DELETE FROM change_units WHERE change_id = ?').run(changeId);
  const ins = db.prepare(
    `INSERT INTO change_units (change_id, eid, path, unit, kind, before_hash, after_hash, lines_added, lines_removed,
                               out_of_scope, why, evidence, at)
     VALUES (?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?, ?)`,
  );
  for (const u of report.units) {
    ins.run(
      changeId,
      u.eid,
      u.path,
      u.name,
      u.kind,
      u.added,
      u.removed,
      u.outOfScope ? 1 : 0,
      [u.why, u.inNotTouch ? '⚠ 落在声明不动清单里' : null].filter(Boolean).join(' ｜ ') || null,
      `${u.path}:${u.start}-${u.end}`,
      at,
    );
  }
  db.prepare(
    "UPDATE changes SET status = 'applied', out_of_scope = ?, scope_stat = ?, commit_sha = COALESCE(?, commit_sha), base_commit = COALESCE(base_commit, ?) WHERE id = ?",
  ).run(
    JSON.stringify(report.units.filter((u) => u.outOfScope).map((u) => u.eid).filter((n): n is number => typeof n === 'number')),
    // base/head 一起存：页面要按 base 去取"原来"的六槽位，只存数字不够
    JSON.stringify({ ...report.stat, base: report.base, head: report.head }),
    commitSha,
    report.base,
    changeId,
  );
}

/** 抽取器认识的后缀。不在其中的文件（.md/.json/.png…）本来就没有行区间，不该报"过期"。 */
const EXTRACTABLE = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.py', '.html', '.htm']);

/** 索引新鲜度：被改的文件 mtime 晚于 indexed_at 就要告警（行区间会错位，不能静默）。 */
export function staleFiles(db: SqliteDatabase, root: string, files: string[]): string[] {
  const q = db.prepare('SELECT MAX(indexed_at) t FROM code_locations WHERE path = ?');
  const out: string[] = [];
  for (const f of files) {
    if (!EXTRACTABLE.has(path.extname(f).toLowerCase())) continue;
    const row = q.get(f) as { t: string | null } | undefined;
    if (!row?.t) {
      out.push(`${f}（未抽取）`);
      continue;
    }
    try {
      const mtime = new Date(statSync(path.join(root, f)).mtimeMs).toISOString();
      if (mtime > row.t) out.push(f);
    } catch {
      /* 文件已删：不算过期 */
    }
  }
  return out;
}

/** 终端渲染（≤40 行）。越界与"声明不动却动了"排最前。 */
export function renderScope(report: ScopeReport, renderPlanLine?: string): string {
  const L: string[] = [];
  if (renderPlanLine) L.push(renderPlanLine);
  const s = report.stat;
  L.push(`实测 ${report.base} → ${report.head}：${s.files} 文件 · ${s.units} 单元 · +${s.add} −${s.del}`);
  const flagged = report.units.filter((u) => u.outOfScope || u.inNotTouch);
  if (flagged.length) {
    L.push(`越界 ${s.oos}${s.notTouchHit ? ` ｜ 撞不动清单 ${s.notTouchHit}` : ''}`);
    for (const u of flagged.slice(0, 12)) {
      const tag = u.inNotTouch ? '✖ 声明不动' : '⚠ 声明外';
      L.push(`  ${tag} ${u.path}${u.name ? '#' + u.name : '(文件级)'}:${u.start}-${u.end}  +${u.added} −${u.removed}`);
      if (u.why) L.push(`      ${u.why}`);
    }
    if (flagged.length > 12) L.push(`  …另 ${flagged.length - 12} 个`);
  } else if (s.units) {
    L.push('越界 0（全部落在声明内）');
  }
  if (report.declaredUntouched.length) L.push(`声明了却没动 ${report.declaredUntouched.length}：${report.declaredUntouched.join(' · ')}`);
  if (report.unresolvedDeclared.length) L.push(`⚠ 声明未命中 ${report.unresolvedDeclared.length}：${report.unresolvedDeclared.join(' · ')}`);
  if (report.staleFiles.length) L.push(`⚠ 索引过期 ${report.staleFiles.length}：先 codemap extract，否则行区间会错位`);
  if (report.outOfRepo) L.push(`（另有 ${report.outOfRepo} 个文件在这个项目之外，未计入账本；要看加 --whole-repo）`);
  const others = report.units.filter((u) => u.kind === 'non-code');
  if (others.length) L.push(`（另有 ${others.length} 个非代码文件，不算逻辑单元：${others.map((u) => u.path).join(' · ')}）`);
  return L.join('\n');
}
