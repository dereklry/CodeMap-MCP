/**
 * S2：从 L1 事故推断候选约束（2026-10-24）。
 *
 * 输入：一条 tier=bugfix 的事故约束（commit/symptom/sites/repro）。
 * 做法：git show 出修复 diff → 从 added/removed 行里找"修复所立的守卫/顺序/优先级" →
 *       生成 1–5 条候选（带 diff 落点与证据）→ 与现有约束做覆盖判定。
 *
 * 纪律：
 *   - 候选是**推断**，不是事实；默认只读，不自动升 L1/L2，不自动 gate；
 *   - 只从 diff 找信号，不读 L1 的 statement 抄答案（避免"自证"）；
 *   - `--verify` 只验证**整体修复**（当前 pass / 父提交 fail）；候选级最小集是 S2.5。
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import type { SqliteDatabase } from '../store/sqlite.js';
import { ElementService, type Result } from './elements.js';
import { projectRootOf } from './code-file.js';

export type InferVerification = 'command' | 'test' | 'needs-browser' | 'unknown';

export interface DiffLine {
  type: '+' | '-';
  file: string;
  line: number;
  text: string;
}

export interface InferCandidate {
  kind: string;
  statement: string;
  file: string;
  line: number;
  site: string;
  evidence: string[];
  score: number;
  verification: InferVerification;
  /** 候选级反事实用：这条候选对应的修复行（+ 新增 / - 删除） */
  addedLines?: DiffLine[];
  removedLines?: DiffLine[];
  /** 现有约束里已经说过同一件事 */
  coveredBy?: number;
  coveredStatement?: string;
}

export interface InferReport {
  bugfix: {
    eid: number;
    name: string;
    ref: string | null;
    symptom: string;
    statement: string;
    commit: string;
    repro: string;
    test: string;
    projectRoot: string | null;
  };
  files: string[];
  candidates: InferCandidate[];
  covered: number;
  notes: string[];
}

export interface InferOptions {
  /** 测试注入：直接给 diff，不走 git */
  diffText?: string;
  max?: number;
}

export interface InferVerifyReport {
  verdict: 'repro-verified' | 'not-discriminative' | 'current-failing' | 'needs-browser' | 'unknown';
  current: number | null;
  parent: number | null;
  note: string;
}

export interface MinimizeReport {
  verdict: 'minimal-set' | 'no-command' | 'unknown' | 'no-candidates';
  /** 候选在 report.candidates 里的下标 */
  essential: number[];
  redundant: number[];
  note: string;
}

const sha = (s: string): string => createHash('sha1').update(s).digest('hex').slice(0, 10);
const clip = (s: string, n: number): string => (s.length > n ? s.slice(0, n) + '…' : s);

function field(db: SqliteDatabase, eid: number, key: string): string {
  const r = db.prepare('SELECT value FROM element_fields WHERE eid = ? AND key = ?').get(eid, key) as
    | { value: string }
    | undefined;
  if (!r) return '';
  try {
    const v = JSON.parse(r.value) as unknown;
    return typeof v === 'string' ? v : JSON.stringify(v);
  } catch {
    return r.value;
  }
}

function isCodeFile(file: string): boolean {
  const f = file.replace(/\\/g, '/');
  if (/^(docs|test|tests|dist|node_modules|third_party|examples?)\//i.test(f)) return false;
  return /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|py|html?|css)$/i.test(f);
}

/** 解析 unified diff：只回代码文件里的 + / - 行（带新旧行号） */
export function parseDiff(diff: string): { added: DiffLine[]; removed: DiffLine[]; files: string[] } {
  const added: DiffLine[] = [];
  const removed: DiffLine[] = [];
  const files = new Set<string>();
  let file = '';
  let oldLn = 0;
  let newLn = 0;
  for (const raw of diff.split('\n')) {
    if (raw.startsWith('+++ b/')) {
      file = raw.slice(6).trim();
      if (isCodeFile(file)) files.add(file);
      continue;
    }
    if (raw.startsWith('+++ ')) {
      file = '';
      continue;
    }
    const h = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
    if (h) {
      oldLn = Number(h[1]);
      newLn = Number(h[2]);
      continue;
    }
    if (!file || !isCodeFile(file)) continue;
    if (raw.startsWith('+')) {
      added.push({ type: '+', file, line: newLn, text: raw.slice(1) });
      newLn++;
    } else if (raw.startsWith('-')) {
      removed.push({ type: '-', file, line: oldLn, text: raw.slice(1) });
      oldLn++;
    } else if (raw.startsWith(' ')) {
      oldLn++;
      newLn++;
    }
  }
  return { added, removed, files: [...files] };
}

function tokens(s: string): Set<string> {
  const out = new Set<string>();
  const clean = s.replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  for (const w of clean.match(/[A-Za-z_][A-Za-z0-9_]{2,}/g) ?? []) out.add(w.toLowerCase());
  const cjk = clean.replace(/[^\u4e00-\u9fff]/g, '');
  for (let i = 0; i + 2 <= cjk.length; i++) out.add(cjk.slice(i, i + 2));
  return out;
}

/** 交集/较小集合：0–1。用于"候选是否已被现有约束说过" */
export function statementOverlap(a: string, b: string): number {
  const ta = tokens(a);
  const tb = tokens(b);
  if (!ta.size || !tb.size) return 0;
  let hit = 0;
  for (const t of ta) if (tb.has(t)) hit++;
  return hit / Math.min(ta.size, tb.size);
}

function first(list: DiffLine[], re: RegExp): DiffLine | undefined {
  return list.find((l) => re.test(l.text));
}

function addUnique(list: InferCandidate[], c: Omit<InferCandidate, 'verification'>): void {
  if (list.some((x) => x.kind === c.kind && x.statement === c.statement)) return;
  list.push({ ...c, verification: 'unknown' });
}

/**
 * 从修复 diff 生成候选（纯函数，测试直接喂字符串）。
 * 只认"修复新增的守卫/顺序/优先级/清理"与"被删掉的坏形态"；不猜跨文件契约。
 */
export function inferFromDiff(diff: string, opts: { max?: number } = {}): { candidates: InferCandidate[]; files: string[] } {
  const { added, removed, files } = parseDiff(diff);
  const out: InferCandidate[] = [];

  // 1) DOM 重复/残影：只从当前层取节点 + append 前清旧层 + 目标层空早退
  const bands = first(added, /bandsCards/) ?? first(added, /querySelectorAll\(['"]\.card['"]\)/);
  const clear = first(added, /innerHTML\s*=\s*['"]{2}/);
  const early = first(added, /if\s*\(\s*![\w$]*(?:Cards|cards)\.length\s*\)/);
  const badCards = first(removed, /const\s+cards\s*=\s*\[\.\.\.document\.querySelectorAll/);
  if ((bands || badCards) && clear) {
    const ev = [bands, early, clear, badCards].filter(Boolean) as DiffLine[];
    addUnique(out, {
      kind: 'FRAME',
      statement: '同一 E-号只能有一个 DOM 节点；只从当前层取卡；append 前清旧层；目标层为空早退',
      file: ev[0]!.file,
      line: ev[0]!.line,
      site: `${ev[0]!.file}:${ev[0]!.line}`,
      evidence: ev.slice(0, 4).map((l) => `${l.type} ${clip(l.text.trim(), 100)}`),
      addedLines: ev.filter((l) => l.type === '+'),
      removedLines: ev.filter((l) => l.type === '-'),
      score: 10 + ev.length,
    });
  }

  // 2) 命中优先级：锚点/覆盖层默认 pointer-events:none，只有模式开启才 auto
  const peNone = first(added, /pointer-events\s*:\s*none/i);
  const peAuto = first(added, /pointer-events\s*:\s*auto/i);
  const modeSel = first(added, /(?:body\.[\w-]*anchor|anchor-mode)/i);
  if (peNone && peAuto && modeSel) {
    const ev = [...new Map([peNone, modeSel, peAuto].map((l) => [`${l.file}:${l.line}`, l])).values()];
    addUnique(out, {
      kind: 'PRIORITY',
      statement: '重叠命中：默认不接管点击；只有对应模式开启时才启用 pointer-events',
      file: ev[0]!.file,
      line: ev[0]!.line,
      site: `${ev[0]!.file}:${ev[0]!.line}`,
      evidence: ev.map((l) => `+ ${clip(l.text.trim(), 100)}`),
      addedLines: ev,
      score: 12,
    });
  }

  // 3) 模式互斥/守卫：拖动或命中前先判模式
  const guardAll = added.filter((l) => /if\s*\(\s*![^)]*(?:MOVE_MODE|MOVE_ANCHOR|MODE)[^)]*\)\s*return/.test(l.text));
  const modeGuard = guardAll.find((l) => l.text.includes('MOVE_MODE') && l.text.includes('MOVE_ANCHOR'));
  if (modeGuard) {
    addUnique(out, {
      kind: 'STATE',
      statement: '移动方块与移动锚点互斥：命中/拖动前先判模式',
      file: modeGuard.file,
      line: modeGuard.line,
      site: `${modeGuard.file}:${modeGuard.line}`,
      evidence: [`+ ${clip(modeGuard.text.trim(), 120)}`],
      addedLines: [modeGuard],
      score: 11,
    });
  }
  const dotGuard = guardAll.find((l) => /!\s*dot/.test(l.text) && l.text.includes('MOVE_ANCHOR'));
  if (dotGuard && dotGuard !== modeGuard) {
    addUnique(out, {
      kind: 'GUARD',
      statement: '锚点拖动前先判模式：不是锚点态直接返回',
      file: dotGuard.file,
      line: dotGuard.line,
      site: `${dotGuard.file}:${dotGuard.line}`,
      evidence: [`+ ${clip(dotGuard.text.trim(), 120)}`],
      addedLines: [dotGuard],
      score: 7,
    });
  }

  // 4) 手势分流：创建/拖动不得落入打开处理器
  const stop = first(added, /stopPropagation\(|preventDefault\(/);
  const gestureWord = first(added, /dblclick|doubleclick|(?:^|[^\w])open(?:$|[^\w])|新建|打开/i);
  if (stop && gestureWord) {
    addUnique(out, {
      kind: 'GESTURE',
      statement: '创建/拖动手势不得落入打开处理器：命中前先分流',
      file: stop.file,
      line: stop.line,
      site: `${stop.file}:${stop.line}`,
      evidence: [`+ ${clip(stop.text.trim(), 100)}`, `+ ${clip(gestureWord.text.trim(), 100)}`],
      addedLines: [stop, gestureWord].filter((l) => l.type === '+'),
      score: 9,
    });
  }

  // 5) 通用形态：只在没有更强候选时补
  const sort = first(added, /\.sort\s*\(/);
  if (sort) {
    addUnique(out, {
      kind: 'ORDER',
      statement: '排序/顺序：先排序再取用，别把顺序依赖改掉',
      file: sort.file,
      line: sort.line,
      site: `${sort.file}:${sort.line}`,
      evidence: [`+ ${clip(sort.text.trim(), 100)}`],
      addedLines: [sort],
      score: 5,
    });
  }
  const ver = first(added, /expectedVersion|version_conflict/);
  if (ver) {
    addUnique(out, {
      kind: 'VERSION',
      statement: '写入必须带版本号/乐观锁，漏了会静默覆盖',
      file: ver.file,
      line: ver.line,
      site: `${ver.file}:${ver.line}`,
      evidence: [`+ ${clip(ver.text.trim(), 100)}`],
      addedLines: [ver],
      score: 5,
    });
  }
  const idem = first(added, /INSERT\s+OR\s+(?:IGNORE|REPLACE)/i);
  if (idem) {
    addUnique(out, {
      kind: 'IDEMPOTENT',
      statement: '重复写入必须幂等（INSERT OR IGNORE / 稳定 key）',
      file: idem.file,
      line: idem.line,
      site: `${idem.file}:${idem.line}`,
      evidence: [`+ ${clip(idem.text.trim(), 100)}`],
      addedLines: [idem],
      score: 5,
    });
  }

  const order: Record<string, number> = { FRAME: 0, PRIORITY: 1, STATE: 2, GUARD: 3, GESTURE: 4, ORDER: 5, VERSION: 5, IDEMPOTENT: 5 };
  const max = Math.max(1, Math.min(8, opts.max ?? 5));
  const candidates = out
    .sort((a, b) => (order[a.kind] ?? 9) - (order[b.kind] ?? 9) || b.score - a.score || a.site.localeCompare(b.site))
    .slice(0, max);
  return { candidates, files };
}

function constraintsOnSites(db: SqliteDatabase, eids: number[]): Array<{ eid: number; kind: string; statement: string; tier: string }> {
  if (!eids.length) return [];
  const ph = eids.map(() => '?').join(',');
  const rows = db
    .prepare(
      `SELECT r.dst, c.eid,
              (SELECT json_extract(value,'$') FROM element_fields WHERE eid=c.eid AND key='kind') kind,
              (SELECT json_extract(value,'$') FROM element_fields WHERE eid=c.eid AND key='statement') statement,
              (SELECT json_extract(value,'$') FROM element_fields WHERE eid=c.eid AND key='tier') tier
       FROM relations r JOIN elements c ON c.eid = r.src AND c.type = 'constraint' AND c.state != 'missing'
       WHERE r.kind = 'references' AND c.deleted_at IS NULL AND r.dst IN (${ph})
       ORDER BY CASE WHEN tier = 'bugfix' THEN 0 ELSE 1 END, c.eid`,
    )
    .all(...eids) as Array<{ dst: number; eid: number; kind: string | null; statement: string | null; tier: string | null }>;
  return rows.map((r) => ({ eid: r.eid, kind: r.kind ?? '', statement: r.statement ?? '', tier: r.tier ?? 'auto' }));
}

function classifyVerification(repro: string, test: string): InferVerification {
  if (test.trim()) return 'test';
  const r = repro.trim();
  if (!r) return 'unknown';
  if (/^(?:\?|https?:\/\/|probe|browser)/i.test(r) || /probe=\d/.test(r)) return 'needs-browser';
  if (/^(?:node|npm|npx|pnpm|yarn|pwsh|powershell|python|py)\b/i.test(r)) return 'command';
  return 'unknown';
}

/** 从 L1 事故记录取 commit/diff → 候选 + 覆盖判定 */
export function inferConstraints(
  db: SqliteDatabase,
  svc: ElementService,
  bugfixEid: number,
  opts: InferOptions = {},
): Result<InferReport> {
  const card = svc.get(bugfixEid, false);
  if (!card.ok) return { ok: false, reason: 'not_found', hint: `E-${bugfixEid} 不存在或已删除。` };
  if (card.data.type !== 'constraint') return { ok: false, reason: 'not_constraint', hint: 'constraint_infer 只接受 L1 事故约束（type=constraint, tier=bugfix）。' };
  const tier = field(db, bugfixEid, 'tier');
  if (tier !== 'bugfix') return { ok: false, reason: 'not_bugfix', hint: '这条不是 L1 事故约束；先用 bugfix_record 记录真实修复。' };
  const commit = field(db, bugfixEid, 'commit');
  const symptom = field(db, bugfixEid, 'symptom');
  const statement = field(db, bugfixEid, 'statement');
  const repro = field(db, bugfixEid, 'repro');
  const test = field(db, bugfixEid, 'test');
  const sites = db
    .prepare(
      `SELECT e.eid,
              (SELECT json_extract(value,'$') FROM element_fields WHERE eid=e.eid AND key='file') file,
              (SELECT json_extract(value,'$') FROM element_fields WHERE eid=e.eid AND key='line') line
       FROM relations r JOIN elements e ON e.eid = r.dst AND e.type = 'code_symbol' AND e.deleted_at IS NULL
       WHERE r.src = ? AND r.kind = 'references'`,
    )
    .all(bugfixEid) as Array<{ eid: number; file: string | null; line: number | string | null }>;
  if (!sites.length) return { ok: false, reason: 'no_sites', hint: '这条事故约束没有 references 到代码符号，无法定位 diff。' };
  const projectRoot = projectRootOf(db, sites[0]!.eid);
  let diffText = opts.diffText ?? '';
  if (!diffText) {
    if (!commit) return { ok: false, reason: 'no_commit', hint: '这条 L1 没记 commit/repro；infer 需要 commit 或显式 diff。' };
    if (!projectRoot) return { ok: false, reason: 'no_project_root', hint: '找不到项目根，无法 git show。' };
    const r = spawnSync('git', ['-C', projectRoot, 'show', '--format=', '--unified=2', commit], {
      encoding: 'utf8',
      timeout: 20000,
      maxBuffer: 20 * 1024 * 1024,
    });
    if (r.status !== 0) {
      return { ok: false, reason: 'git_failed', hint: `git show ${commit} 失败：${(r.stderr || r.stdout || '').trim().slice(0, 200)}` };
    }
    diffText = r.stdout ?? '';
  }
  const { candidates, files } = inferFromDiff(diffText, { max: opts.max });
  // git show 的路径相对 git 根；项目根可能是子目录（本仓 dsh-CodeMap-MCP/）。
  // 把候选落点折回项目相对路径，否则 element_get/status 对不上 code_locations。
  let prefix = '';
  if (projectRoot) {
    const top = spawnSync('git', ['-C', projectRoot, 'rev-parse', '--show-toplevel'], { encoding: 'utf8', timeout: 10000 });
    if (top.status === 0) {
      const rel = relative((top.stdout ?? '').trim(), projectRoot).replace(/\\/g, '/');
      if (rel && rel !== '.') prefix = rel.replace(/\/$/, '');
    }
  }
  const norm = (f: string): string => (prefix && f.startsWith(prefix + '/') ? f.slice(prefix.length + 1) : f);
  const normFiles = files.map(norm);
  for (const c of candidates) {
    c.file = norm(c.file);
    c.site = `${c.file}:${c.line}`;
  }
  const existing = constraintsOnSites(db, sites.map((s) => s.eid));
  const verification = classifyVerification(repro, test);
  for (const c of candidates) {
    c.verification = verification;
    let best: { eid: number; statement: string; score: number } | null = null;
    for (const e of existing) {
      const score = statementOverlap(c.statement, e.statement);
      if (!best || score > best.score) best = { eid: e.eid, statement: e.statement, score };
    }
    if (best && best.score >= 0.2) {
      c.coveredBy = best.eid;
      c.coveredStatement = best.statement;
    }
  }
  const notes = [
    `commit=${commit || '(无)'} · diff 文件 ${files.length} · 证据行 ${candidates.reduce((n, c) => n + c.evidence.length, 0)}`,
    verification === 'needs-browser'
      ? `repro 是浏览器探针（${repro}）：--verify 需浏览器；先人工/probe 确认`
      : verification === 'command'
        ? `repro 是命令（${repro}）：可 --verify（当前 pass / 父提交 fail）`
        : test
          ? `有回归测试记录（${test}）：可作为 test-backed 的证据`
          : '没有可执行 repro/test：候选保持 candidate',
  ];
  return {
    ok: true,
    data: {
      bugfix: {
        eid: bugfixEid,
        name: card.data.name,
        ref: card.data.ref,
        symptom,
        statement,
        commit,
        repro,
        test,
        projectRoot,
      },
      files: normFiles,
      candidates,
      covered: candidates.filter((c) => c.coveredBy != null).length,
      notes,
    },
  };
}

function runCmd(cmd: string, cwd: string): { ok: boolean; out: string } {
  const r = spawnSync(cmd, { cwd, shell: true, encoding: 'utf8', timeout: 120000, maxBuffer: 10 * 1024 * 1024 });
  const out = `${r.stdout ?? ''}${r.stderr ?? ''}`.trim();
  return { ok: r.status === 0, out };
}

/**
 * 整体修复验证（S2 级）：当前 HEAD 上 repro 通过、父提交上失败 ⇒ repro-verified。
 * 只对 command 类 repro；浏览器探针返回 needs-browser；候选级最小集仍是 S2.5。
 */
export function verifyWholeFix(report: InferReport): InferVerifyReport {
  const cmd = report.bugfix.repro.trim();
  const root = report.bugfix.projectRoot;
  if (!root) return { verdict: 'unknown', current: null, parent: null, note: '找不到项目根' };
  if (!cmd || /^(?:\?|https?:\/\/|probe|browser)/i.test(cmd) || /probe=\d/.test(cmd)) {
    return { verdict: 'needs-browser', current: null, parent: null, note: 'repro 是浏览器探针：请在浏览器跑，或补一个 command 类 repro' };
  }
  const cur = runCmd(cmd, root);
  if (!cur.ok) return { verdict: 'current-failing', current: 0, parent: null, note: `当前代码 repro 失败：${clip(cur.out.split(/\r?\n/).slice(-2).join(' | '), 160)}` };
  const tmp = mkdtempSync(join(tmpdir(), 'codemap-infer-'));
  try {
    const add = spawnSync('git', ['-C', root, 'worktree', 'add', '--detach', tmp, `${report.bugfix.commit}^`], {
      encoding: 'utf8',
      timeout: 30000,
    });
    if (add.status !== 0) {
      return { verdict: 'unknown', current: 0, parent: null, note: `父提交 worktree 失败：${(add.stderr || add.stdout || '').trim().slice(0, 160)}` };
    }
    const par = runCmd(cmd, tmp);
    if (!par.ok && /Cannot find module|ENOENT|not found/i.test(par.out)) {
      return { verdict: 'unknown', current: 0, parent: null, note: `父提交缺依赖，不能判失败：${clip(par.out.split(/\r?\n/).slice(-2).join(' | '), 160)}` };
    }
    return par.ok
      ? { verdict: 'not-discriminative', current: 0, parent: 0, note: '父提交也通过：这个 repro 不能区分修复前后' }
      : { verdict: 'repro-verified', current: 0, parent: 1, note: '当前通过 / 父提交失败（整体修复级）' };
  } finally {
    spawnSync('git', ['-C', root, 'worktree', 'remove', '--force', tmp], { encoding: 'utf8', timeout: 30000 });
    rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * 把一条候选的 added 行从 worktree 文件里删掉；返回实际删了几行。
 * 行号来自修复提交的新文件；worktree 就停在那个提交，所以行号对得上；对不上再按文本找。
 */
function removeAddedLines(worktree: string, lines: DiffLine[]): number {
  const byFile = new Map<string, Map<number, string>>();
  for (const l of lines) {
    if (l.type !== '+') continue;
    if (!byFile.has(l.file)) byFile.set(l.file, new Map());
    byFile.get(l.file)!.set(l.line, l.text);
  }
  let removed = 0;
  for (const [file, lineMap] of byFile) {
    const p = join(worktree, file);
    let text: string;
    try {
      text = readFileSync(p, 'utf8');
    } catch {
      continue;
    }
    const arr = text.split('\n');
    const idxs: number[] = [];
    for (const [lineNo, want] of lineMap) {
      const idx = lineNo - 1;
      if (idx >= 0 && idx < arr.length && arr[idx]!.trim() === want.trim()) idxs.push(idx);
      else {
        const found = arr.findIndex((x) => x.trim() === want.trim());
        if (found >= 0) idxs.push(found);
      }
    }
    for (const idx of [...new Set(idxs)].sort((a, b) => b - a)) {
      arr.splice(idx, 1);
      removed++;
    }
    writeFileSync(p, arr.join('\n'));
  }
  return removed;
}

/**
 * 候选级最小集（S2.5）：在修复提交的 worktree 上，逐条移除候选的 added 行；
 * 移除后 repro 仍通过 ⇒ 该候选冗余；移除后失败 ⇒ 该候选必要。
 * 贪心累积：最后剩下的候选是"仍能通过 repro 的最小集"（仅对 command 类 repro）。
 */
export function minimizeCandidates(report: InferReport): MinimizeReport {
  const cmd = report.bugfix.repro.trim();
  const root = report.bugfix.projectRoot;
  if (!report.candidates.length) return { verdict: 'no-candidates', essential: [], redundant: [], note: '没有候选' };
  if (!root || !report.bugfix.commit) return { verdict: 'unknown', essential: [], redundant: [], note: '缺项目根或 commit' };
  if (!/^(?:node|npm|npx|pnpm|yarn|pwsh|powershell|python|py)\b/i.test(cmd)) {
    return { verdict: 'no-command', essential: [], redundant: [], note: 'repro 不是 command（浏览器探针不能自动 toggle）' };
  }
  const tmp = mkdtempSync(join(tmpdir(), 'codemap-min-'));
  const git = (...a: string[]) => spawnSync('git', ['-C', root, ...a], { encoding: 'utf8', timeout: 30000 });
  const gitTmp = (...a: string[]) => spawnSync('git', ['-C', tmp, ...a], { encoding: 'utf8', timeout: 30000 });
  try {
    const add = git('worktree', 'add', '--detach', tmp, report.bugfix.commit);
    if (add.status !== 0) return { verdict: 'unknown', essential: [], redundant: [], note: `worktree 失败：${(add.stderr || '').trim().slice(0, 160)}` };
    const base = runCmd(cmd, tmp);
    if (!base.ok) return { verdict: 'unknown', essential: [], redundant: [], note: `修复提交上 repro 不通过：${clip(base.out.split(/\r?\n/).slice(-2).join(' | '), 160)}` };
    const removed: number[] = [];
    let noLines = 0;
    for (let i = 0; i < report.candidates.length; i++) {
      const c = report.candidates[i]!;
      if (!c.addedLines?.length) {
        noLines++;
        continue;
      }
      gitTmp('checkout', '--', '.');
      const all = [...removed.flatMap((j) => report.candidates[j]!.addedLines ?? []), ...c.addedLines];
      if (!removeAddedLines(tmp, all)) continue;
      const r = runCmd(cmd, tmp);
      if (r.ok) removed.push(i);
      else gitTmp('checkout', '--', '.');
    }
    gitTmp('checkout', '--', '.');
    const allRemoved = removed.flatMap((j) => report.candidates[j]!.addedLines ?? []);
    if (allRemoved.length) removeAddedLines(tmp, allRemoved);
    const final = runCmd(cmd, tmp);
    const essential = report.candidates
      .map((c, i) => ({ c, i }))
      .filter(({ c, i }) => !!c.addedLines?.length && !removed.includes(i))
      .map(({ i }) => i);
    if (!final.ok) {
      return { verdict: 'unknown', essential, redundant: removed, note: '移除冗余后 repro 反而失败（候选间有交互），需要人工复核' };
    }
    return {
      verdict: 'minimal-set',
      essential,
      redundant: removed,
      note: `最小集 ${essential.length}（必要）/ ${report.candidates.length}（总）${noLines ? `；${noLines} 条无 added 行未参与` : ''}`,
    };
  } finally {
    git('worktree', 'remove', '--force', tmp);
    rmSync(tmp, { recursive: true, force: true });
  }
}


export function saveInferCandidates(
  svc: ElementService,
  db: SqliteDatabase,
  report: InferReport,
): { saved: number; eids: number[] } {
  const project = (report.bugfix.ref ?? '').split(':')[0] || `E${report.bugfix.eid}`;
  const rel = db
    .prepare(
      `SELECT e.eid,
              (SELECT json_extract(value,'$') FROM element_fields WHERE eid=e.eid AND key='file') file,
              (SELECT json_extract(value,'$') FROM element_fields WHERE eid=e.eid AND key='line') line
       FROM relations r JOIN elements e ON e.eid = r.dst AND e.type = 'code_symbol' AND e.deleted_at IS NULL
       WHERE r.src = ? AND r.kind = 'references'`,
    )
    .all(report.bugfix.eid) as Array<{ eid: number; file: string | null; line: number | string | null }>;
  const first = rel.find((s) => s.file);
  const eids: number[] = [];
  const at = new Date().toISOString();
  for (const c of report.candidates) {
    if (c.coveredBy != null) continue;
    const ref = `${project}:constraint:infer:${sha(`${c.kind}|${c.statement}|${c.site}`)}`;
    const r = svc.upsert({
      type: 'constraint',
      ref,
      name: `${c.kind} · ${clip(c.statement, 24)}（推断候选）`,
      summary: `推断候选：${c.statement}`,
      authorKind: 'agent',
      origin: 'human',
      protectHuman: true,
      fields: {
        kind: { value: c.kind },
        statement: { value: c.statement },
        site: { value: c.site, evidence: [{ kind: 'file', path: c.file, lines: String(c.line) }] },
        tier: { value: 'auto' },
        confidence: { value: 'inferred' },
        basis: { value: 'infer' },
        verification: { value: 'candidate' },
        source: { value: 'constraint_infer' },
        symbol_eid: { value: first?.eid ?? 0 },
      },
    });
    if (!r.ok) continue;
    eids.push(r.data.eid);
    if (first) {
      db.prepare('UPDATE elements SET project_id = ? WHERE eid = ?').run(
        (db.prepare('SELECT project_id FROM elements WHERE eid = ?').get(first.eid) as { project_id: number | null }).project_id,
        r.data.eid,
      );
      db.prepare(
        `INSERT OR IGNORE INTO relations (src, dst, kind, provenance, status, created_at) VALUES (?, ?, 'references', 'manual', 'pending', ?)`,
      ).run(r.data.eid, first.eid, at);
    }
  }
  return { saved: eids.length, eids };
}
