/**
 * constraints：两种模式。
 *   - 默认：D1–D29 与 22 条坑建成元素后的检索（P4）；
 *   - `tier=bugfix|auto|infer|declared`：改查**代码约束**（L1 事故 / L2 自动 / L2 推断 / 声明），
 *     不再混 D/K 文档决策。这样 AI 可以直接问"只看事故约束"。
 *
 * 排序是确定性的：命中词数 → L1 优先 → E 号。没有语义腿（总闸关着），中文靠字面命中。
 */

import type { SqliteDatabase } from '../store/sqlite.js';

export interface ConstraintItem {
  eid: number;
  name: string;
  kind: string;
  rule: string;
  source: string;
  score: number;
  /** 代码约束模式 */
  tier?: string;
  site?: string;
  symptom?: string;
  commit?: string;
  verification?: string;
}

export interface ConstraintsData {
  query: string;
  kind: string | null;
  mode: 'policy' | 'code';
  tier: string | null;
  total: number;
  items: ConstraintItem[];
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

function tokensOf(query: string): string[] {
  return query
    .toLowerCase()
    .split(/[\s,，。;；:：、/\\|()（）"'`]+/)
    .filter((t) => t.length >= 2)
    .slice(0, 8);
}

function codeConstraintsData(
  db: SqliteDatabase,
  opts: { query?: string; eid?: number; kind?: string; tier: string; limit: number },
): ConstraintsData {
  let query = (opts.query ?? '').trim();
  if (!query && opts.eid != null) {
    const row = db.prepare('SELECT name, summary FROM elements WHERE eid = ?').get(opts.eid) as
      | { name: string; summary: string | null }
      | undefined;
    if (row) query = `${row.name} ${row.summary ?? ''}`.trim();
  }
  const tokens = tokensOf(query);
  const tier = opts.tier;
  const tierWhere =
    tier === 'all'
      ? '1=1'
      : tier === 'bugfix'
      ? `(SELECT json_extract(value,'$') FROM element_fields WHERE eid=e.eid AND key='tier')='bugfix'`
      : tier === 'infer'
        ? `(SELECT json_extract(value,'$') FROM element_fields WHERE eid=e.eid AND key='basis')='infer'`
        : tier === 'declared'
          ? `(SELECT json_extract(value,'$') FROM element_fields WHERE eid=e.eid AND key='basis')='declared'`
          : `COALESCE((SELECT json_extract(value,'$') FROM element_fields WHERE eid=e.eid AND key='tier'),'auto')='auto'
             AND COALESCE((SELECT json_extract(value,'$') FROM element_fields WHERE eid=e.eid AND key='basis'),'') NOT IN ('infer','declared')`;
  const rows = db
    .prepare(
      `SELECT e.eid, e.name,
              (SELECT json_extract(value,'$') FROM element_fields WHERE eid=e.eid AND key='kind') kind,
              (SELECT json_extract(value,'$') FROM element_fields WHERE eid=e.eid AND key='statement') statement,
              (SELECT json_extract(value,'$') FROM element_fields WHERE eid=e.eid AND key='site') site,
              (SELECT json_extract(value,'$') FROM element_fields WHERE eid=e.eid AND key='symptom') symptom,
              (SELECT json_extract(value,'$') FROM element_fields WHERE eid=e.eid AND key='commit') commit_hash,
              (SELECT json_extract(value,'$') FROM element_fields WHERE eid=e.eid AND key='verification') verification,
              (SELECT json_extract(value,'$') FROM element_fields WHERE eid=e.eid AND key='tier') tier
       FROM elements e
       WHERE e.type='constraint' AND e.deleted_at IS NULL AND e.state != 'missing'
         AND ${tierWhere}
       ORDER BY e.eid`,
    )
    .all() as Array<{
    eid: number;
    name: string;
    kind: string | null;
    statement: string | null;
    site: string | null;
    symptom: string | null;
    commit_hash: string | null;
    verification: string | null;
    tier: string | null;
  }>;
  const items: ConstraintItem[] = [];
  for (const r of rows) {
    const kind = r.kind ?? '';
    if (opts.kind && kind !== opts.kind) continue;
    const statement = r.statement ?? '';
    const hay = `${r.name} ${statement} ${r.site ?? ''} ${r.symptom ?? ''}`.toLowerCase();
    let score = tokens.length ? 0 : 1;
    for (const t of tokens) {
      if (hay.includes(t)) score += t.length >= 4 ? 3 : 2;
    }
    if (tokens.length && score === 0) continue;
    items.push({
      eid: r.eid,
      name: r.name,
      kind,
      rule: statement,
      source: r.tier === 'bugfix' ? 'L1 事故' : r.verification ?? r.tier ?? 'auto',
      score,
      tier: r.tier ?? 'auto',
      ...(r.site ? { site: r.site } : {}),
      ...(r.symptom ? { symptom: r.symptom } : {}),
      ...(r.commit_hash ? { commit: r.commit_hash } : {}),
      ...(r.verification ? { verification: r.verification } : {}),
    });
  }
  items.sort(
    (a, b) =>
      (a.tier === 'bugfix' ? 0 : 1) - (b.tier === 'bugfix' ? 0 : 1) ||
      b.score - a.score ||
      a.eid - b.eid,
  );
  return { query, kind: opts.kind ?? null, mode: 'code', tier, total: items.length, items: items.slice(0, opts.limit) };
}

export function constraintsData(
  db: SqliteDatabase,
  opts: { query?: string; eid?: number; kind?: string; limit?: number; tier?: string } = {},
): ConstraintsData {
  const limit = Math.max(1, Math.min(15, opts.limit ?? 6));
  if (opts.tier) return codeConstraintsData(db, { ...opts, tier: opts.tier, limit });
  let query = (opts.query ?? '').trim();
  if (!query && opts.eid != null) {
    const row = db.prepare('SELECT name, summary FROM elements WHERE eid = ?').get(opts.eid) as
      | { name: string; summary: string | null }
      | undefined;
    if (row) query = `${row.name} ${row.summary ?? ''}`.trim();
  }
  const tokens = tokensOf(query);

  const rows = db
    .prepare(
      `SELECT e.eid, e.name, e.summary FROM elements e
       WHERE e.deleted_at IS NULL
         AND EXISTS (SELECT 1 FROM element_fields f WHERE f.eid = e.eid AND f.key = 'kind'
                     AND json_extract(f.value, '$') IN ('decision','pitfall'))
       ORDER BY e.eid`,
    )
    .all() as Array<{ eid: number; name: string; summary: string | null }>;

  const items: ConstraintItem[] = [];
  for (const r of rows) {
    const kind = fieldOf(db, r.eid, 'kind');
    if (opts.kind && kind !== opts.kind) continue;
    const rule = fieldOf(db, r.eid, 'rule');
    const source = fieldOf(db, r.eid, 'source');
    const label = fieldOf(db, r.eid, 'label_zh');
    const hay = `${r.name} ${r.summary ?? ''} ${label} ${rule}`.toLowerCase();
    let score = tokens.length ? 0 : 1;
    for (const t of tokens) {
      if (r.name.toLowerCase().includes(t)) score += 3;
      if (label.toLowerCase().includes(t)) score += 2;
      if (rule.toLowerCase().includes(t)) score += 1;
      if (r.summary && r.summary.toLowerCase().includes(t)) score += 1;
    }
    if (tokens.length && score === 0) continue;
    items.push({ eid: r.eid, name: label || r.name, kind, rule, source, score });
  }
  items.sort((a, b) => b.score - a.score || (a.kind === b.kind ? 0 : a.kind === 'decision' ? -1 : 1) || a.eid - b.eid);

  return { query, kind: opts.kind ?? null, mode: 'policy', tier: null, total: items.length, items: items.slice(0, limit) };
}

/**
 * constraint_search（P1′ 拆名）：**只查代码约束**，跨四个等级（L1 事故／L2 自动／推断／声明）。
 *
 * 为什么要单独立一个名字（评分标准 §4：「constraints 仍 D/K 与代码两义」）：
 * `constraints` 默认查文档决策/坑，给了 tier 才查代码约束——同一个工具两种东西，
 * AI 想用代码约束那条路就得先记得"传个 tier"，忘了就拿到一堆文档决策，还被算成"调了非本段"。
 * 新入口不改旧工具的行为（D32 只做增量），`constraints` 的 `tier` 参数保留兼容。
 */
export function constraintSearchData(
  db: SqliteDatabase,
  opts: { query?: string; eid?: number; kind?: string; tier?: 'all' | 'bugfix' | 'auto' | 'infer' | 'declared'; limit?: number } = {},
): ConstraintsData {
  const limit = Math.max(1, Math.min(20, opts.limit ?? 8));
  return codeConstraintsData(db, {
    query: opts.query,
    eid: opts.eid,
    kind: opts.kind,
    tier: opts.tier ?? 'all',
    limit,
  });
}
