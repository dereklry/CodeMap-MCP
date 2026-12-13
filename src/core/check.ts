/**
 * 收尾闸（v3-c，2026-10-26）：`constraint_check` = 改后"约束还成立吗"的一次性回答。
 *
 * 设计（docs/设计-约束闭环v3-框架申报与断言闸.md §5）：
 *   - **白名单进闸**（D32 防扰核心）：只有 tier=bugfix 或"assertion 非空且（active｜candidate 带 assert_verified）"
 *     的约束跑断言；778 条 L2 自动约束**永不进断言闸**——它们只做既有形态 warn，计数折叠。
 *   - `--assert` 显式才跑断言（拍板 2）；默认只做形态核对。
 *   - **warn 级不阻塞**（拍板 + v2 §9）：check 永远 exit 0；红只有两个出口——改回代码，或 `supersede`。
 *   - 红 ≤5 条，超出折叠计数（反疲劳硬顶 §C4）；总时限 60s，超时如实 truncated。
 *   - supersede（拍板 3：agent 可自跑）：必带 reason；旧约束 status=retired + 留痕，断言文件不自动删（人定）。
 */

import { spawnSync, execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import type { SqliteDatabase } from '../store/sqlite.js';
import type { ElementService } from './elements.js';
import { checkConstraints } from './constraint-status.js';

export interface GateRow {
  eid: number;
  kind: string;
  tier: string;
  status: string;
  site: string;
  assertion: string;
  /** 形态核对（checkConstraints）结果 */
  form: string;
  formNote: string;
  /** 断言执行：pass/red/none/skip(未开 --assert)/truncated(超时未跑) */
  assert: 'pass' | 'red' | 'none' | 'skip' | 'truncated';
  assertNote: string;
}

export interface GateReport {
  files: string[];
  entered: number;
  greens: number;
  reds: GateRow[];
  redsHidden: number;
  warns: Array<{ eid: number; kind: string; note: string }>;
  warnsHidden: number;
  truncated: boolean;
  ms: number;
}

function fieldOf(db: SqliteDatabase, eid: number, key: string): string {
  const r = db.prepare('SELECT value FROM element_fields WHERE eid = ? AND key = ?').get(eid, key) as { value: string } | undefined;
  if (!r) return '';
  try {
    const v = JSON.parse(r.value) as unknown;
    return typeof v === 'string' ? v : JSON.stringify(v);
  } catch {
    return r.value;
  }
}

/** 触碰文件 → 候选约束（site 前缀 或 references 边指向该文件上的符号）；retired 不进闸 */
function candidatesFor(db: SqliteDatabase, files: string[]): number[] {
  const set = new Set<number>();
  for (const f of files) {
    const rel = f.replace(/\\/g, '/').replace(/^\.\//, '');
    const rows = db
      .prepare(
        `SELECT e.eid FROM elements e
         WHERE e.type = 'constraint' AND e.deleted_at IS NULL
           AND (
             (SELECT value FROM element_fields WHERE eid=e.eid AND key='site') LIKE ?
             OR EXISTS (SELECT 1 FROM relations r JOIN code_locations cl ON cl.eid = r.dst
                        WHERE r.src = e.eid AND r.kind = 'references' AND cl.path = ?)
           )`,
      )
      .all(`${rel}:%`, rel) as Array<{ eid: number }>;
    for (const r of rows) set.add(r.eid);
  }
  return [...set];
}

export interface GateOpts {
  assert?: boolean;
  budgetMs?: number;
  maxReds?: number;
}

export function gateCheck(db: SqliteDatabase, root: string, files: string[], opts: GateOpts = {}): GateReport {
  const t0 = Date.now();
  const doAssert = !!opts.assert;
  const budgetMs = opts.budgetMs ?? 60000;
  const maxReds = opts.maxReds ?? 5;
  const eids = candidatesFor(db, files);
  const forms = checkConstraints(db, eids);
  const report: GateReport = { files, entered: 0, greens: 0, reds: [], redsHidden: 0, warns: [], warnsHidden: 0, truncated: false, ms: 0 };
  let timedOut = false;

  for (const eid of eids) {
    const status = fieldOf(db, eid, 'status');
    if (status === 'retired') continue; // supersede 过的不再拦
    const tier = fieldOf(db, eid, 'tier');
    const assertion = fieldOf(db, eid, 'assertion');
    const verified = !!fieldOf(db, eid, 'assert_verified');
    const inWhitelist = tier === 'bugfix' || (!!assertion && (status === 'active' || (status === 'candidate' && verified)));
    if (!inWhitelist) {
      const st = forms.get(eid);
      if (st && st.state !== 'ok') report.warns.push({ eid, kind: fieldOf(db, eid, 'kind'), note: st.note || st.state });
      continue;
    }
    report.entered++;
    const st = forms.get(eid);
    const row: GateRow = {
      eid,
      kind: fieldOf(db, eid, 'kind'),
      tier: tier || 'auto',
      status: status || '—',
      site: fieldOf(db, eid, 'site'),
      assertion,
      form: st?.state ?? 'unknown',
      formNote: st?.note ?? '',
      assert: 'none',
      assertNote: '',
    };
    if (!doAssert) {
      row.assert = assertion ? 'skip' : 'none';
    } else if (assertion) {
      const abs = path.isAbsolute(assertion) ? assertion : path.join(root, assertion);
      if (!existsSync(abs)) {
        row.assert = 'red';
        row.assertNote = `断言文件不在：${assertion}（若有意改约束→supersede；否则补回文件）`;
      } else if (Date.now() - t0 > budgetMs) {
        row.assert = 'truncated';
        row.assertNote = `超 ${budgetMs}ms 预算未跑`;
        timedOut = true;
      } else {
        const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', abs], { cwd: root, encoding: 'utf8', timeout: 30000 });
        if (r.status === 0) {
          row.assert = 'pass';
          row.assertNote = (r.stdout || '').trim().split('\n').pop()?.slice(0, 90) ?? '';
        } else {
          row.assert = 'red';
          row.assertNote = ((r.stderr || '') + (r.stdout || '')).trim().split('\n').slice(-2).join(' | ').slice(0, 180);
        }
      }
    }
    if (row.assert === 'red' || (row.form === 'changed' && !!assertion)) {
      if (report.reds.length < maxReds) report.reds.push(row);
      else report.redsHidden++;
    } else if (row.assert === 'truncated') {
      report.warns.push({ eid, kind: row.kind, note: row.assertNote }); // 超预算未跑：不算过
    } else {
      report.greens++;
    }
  }
  report.truncated = timedOut;
  if (report.warns.length > 3) {
    report.warnsHidden = report.warns.length - 3;
    report.warns = report.warns.slice(0, 3);
  }
  report.ms = Date.now() - t0;
  return report;
}

export function renderGate(r: GateReport): string {
  const lines: string[] = [];
  lines.push(`约束闸 · ${r.files.length} 文件 · 进闸 ${r.entered} · 耗时 ${r.ms}ms`);
  if (r.entered === 0) lines.push('  （白名单里没有本触碰面的约束——不代表没有规则，L2 形态提示见下）');
  lines.push(`  绿 ${r.greens} · 红 ${r.reds.length}${r.redsHidden ? `（另 ${r.redsHidden} 条折叠）` : ''}`);
  for (const x of r.reds) {
    lines.push(`  🔴 ${x.kind} E-${x.eid} ${x.tier === 'bugfix' ? 'L1 ' : ''}${x.site}`);
    if (x.assertNote) lines.push(`     断言：${x.assertNote}`);
    if (x.formNote) lines.push(`     形态：${x.form} ${x.formNote}`);
  }
  if (r.truncated) lines.push(`  ⏱ 超预算，后续断言未跑（如实报，不算过）`);
  for (const w of r.warns) lines.push(`  warn（仅形态，不进闸）：${w.kind} E-${w.eid} ${w.note}`);
  if (r.warnsHidden) lines.push(`  warn 另 ${r.warnsHidden} 条折叠`);
  if (r.reds.length) {
    lines.push(`next 二选一：a) 误伤→把代码改回；b) 有意改约束→codemap constraints supersede E-${r.reds[0]!.eid} --reason "为什么改"`);
  } else {
    lines.push(`next 全绿可收尾；要真跑断言加 --assert（本闸永远 warn 级，不阻塞）`);
  }
  return lines.join('\n');
}

// ---------------------------------------------------------------- supersede

export interface SupersedeResult {
  ok: boolean;
  hint: string;
}

/** 合法改约束的出口：retired + reason 留痕；**不删数据、不删断言文件**（D29 精神：历史留全） */
export function supersedeConstraint(
  svc: ElementService,
  db: SqliteDatabase,
  eid: number,
  reason: string | undefined,
  author: 'agent' | 'human' = 'agent',
): SupersedeResult {
  // 本出口必须带 reason（≥4 字）；不得删除数据与断言文件——只置 retired 留痕（成本保持一条命令，防绕闸）
  const row = db.prepare('SELECT eid, ref, type, name FROM elements WHERE eid = ? AND deleted_at IS NULL').get(eid) as
    | { eid: number; ref: string; type: string; name: string }
    | undefined;
  if (!row || row.type !== 'constraint') return { ok: false, hint: `E-${eid} 不是现役约束元素（constraint 类型；已删的不必 supersede）` };
  const r = (reason ?? '').trim();
  if (r.length < 4) return { ok: false, hint: 'supersede 必须带 --reason "为什么改约束"（≥4 字）——留痕是这个出口的全部价值；成本刻意保持一条命令那么低（低于绕闸）' };
  const current = fieldOf(db, eid, 'status');
  if (current === 'retired') return { ok: false, hint: `E-${eid} 已是 retired，别重复` };
  const iso = new Date().toISOString();
  const res = svc.upsert({
    type: 'constraint',
    ref: row.ref,
    authorKind: author,
    fields: {
      status: { value: 'retired' },
      supersede_reason: { value: r },
      superseded_at: { value: iso },
      superseded_by: { value: author },
    },
  });
  if (!res.ok) return { ok: false, hint: `写入失败：${(res as { hint?: string }).hint ?? 'unknown'}` };
  const assertion = fieldOf(db, eid, 'assertion');
  const hint = [
    `已 supersede E-${eid} ${row.name} · status=retired · reason 已留痕（change_feed/月评可见）`,
    assertion ? `断言文件 ${assertion} 保留未删——确认作废请人工移走；新规矩另走 declare/shell import（candidate）` : '新规矩另走 constraint_declare / shell import（candidate）',
  ].join('\nnext ');
  return { ok: true, hint };
}

// ---------------------------------------------------------------- 文件收集

export function stagedFiles(root: string): string[] {
  try {
    const out = execFileSync('git', ['-C', root, 'diff', '--name-only', '--cached'], { encoding: 'utf8', timeout: 15000 });
    return out.split('\n').map((s) => s.trim()).filter(Boolean);
  } catch {
    return [];
  }
}

/** shell import 过的文件（登记在 codemap.shell.json 里的）——`--shell`/`--mounted` 快捷入口 */
export function touchedCodeFiles(root: string, list: string[]): string[] {
  const ext = /\.(ts|tsx|js|jsx|mjs|cjs|html|css|py)$/i;
  return list.filter((f) => ext.test(f) && existsSync(path.join(root, f)));
}
