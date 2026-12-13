/**
 * impact：动 E-x 会牵到谁（反向 1–2 跳）＋受影响文件/测试。
 *
 * 与 ego 的分工：ego 是「它周围有什么」（双向、给人看结构），
 * impact 是「谁依赖它」（只走入向边、给改代码前做判断）。
 * `strict` 只走 auto 边（D18：人工边把分析带偏时退到机器事实）。
 */

import path from 'node:path';
import type { SqliteDatabase } from '../store/sqlite.js';
import { resolveRoots } from './where.js';
import { checkConstraints } from './constraint-status.js';
import { zonesOfEid } from './shared-zone.js';

export interface ImpactNode {
  eid: number;
  name: string;
  type: string;
  file: string | null;
  line: number | null;
  absPath: string | null;
  depth: number;
  via: string;
  provenance: string;
}

export interface ImpactData {
  root: { eid: number; name: string; type: string; file: string | null; line: number | null };
  depth: number;
  strict: boolean;
  nodes: ImpactNode[];
  edges: Array<{ src: number; dst: number; kind: string; provenance: string }>;
  files: string[];
  tests: string[];
  truncated: boolean;
  /**
   * P2：受影响元素身上的**别处规则**（scope 恒为 neighbor——它们不在你要改的点上，改这里可能顺手破坏）。
   * 只看"谁依赖我"这一向，所以这些规则属于依赖方，不是你改的东西自己的规则。
   */
  constraints: Array<{
    eid: number;
    kind: string;
    statement: string;
    site: string;
    /** L1＝bugfix；L2＝auto */
    tier?: string;
    symptom?: string;
    commit?: string;
    state: 'ok' | 'changed' | 'stale' | 'unknown';
    note?: string;
    on: string;
    onDepth: number;
  }>;
  /**
   * 共享值整体：根符号所在的 zone 里、**不调用根**的其余参与者。
   * impact 只走入向边，所以 B 同读 e 但不管 A 时不会出现在 nodes 里——这一段补它。
   */
  zones: Array<{
    model: string;
    label: string;
    value: string[];
    invariant: string;
    statement: string;
    siblings: Array<{ name: string; file: string; line: number; role: string; note?: string }>;
  }>;
}

const TEST_RE = /(^|\/)(test|tests|__tests__)\//i;

function isTestFile(file: string): boolean {
  return TEST_RE.test(file.replace(/\\/g, '/')) || /\.(test|spec)\.[cm]?[jt]sx?$/i.test(file);
}

function fieldOf(db: SqliteDatabase, eid: number, key: string): string | null {
  const r = db.prepare('SELECT value FROM element_fields WHERE eid = ? AND key = ?').get(eid, key) as { value: string } | undefined;
  if (!r) return null;
  try {
    return JSON.parse(r.value) as string;
  } catch {
    return r.value;
  }
}

/** 模块节点的 files 是数组 ⇒ 受影响文件要把整组算进来（改一个符号，同模块文件都在射程内） */
function filesFieldOf(db: SqliteDatabase, eid: number): string[] {
  const r = db.prepare("SELECT value FROM element_fields WHERE eid = ? AND key = 'files'").get(eid) as { value: string } | undefined;
  if (!r) return [];
  try {
    const v = JSON.parse(r.value) as unknown;
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

export function impactData(
  db: SqliteDatabase,
  eid: number,
  opts: { depth?: 1 | 2; strict?: boolean; limit?: number } = {},
): ImpactData | null {
  const root = db.prepare('SELECT eid, name, type, project_id FROM elements WHERE eid = ? AND deleted_at IS NULL').get(eid) as
    | { eid: number; name: string; type: string; project_id: number | null }
    | undefined;
  if (!root) return null;

  const depth = opts.depth ?? 2;
  const strict = !!opts.strict;
  const limit = Math.max(4, Math.min(40, opts.limit ?? 20));
  const roots = resolveRoots(db);

  const seen = new Set<number>([eid]);
  const nodes: ImpactNode[] = [];
  const edges: ImpactData['edges'] = [];
  let frontier = [eid];
  let truncated = false;

  for (let d = 1; d <= depth; d++) {
    const next: number[] = [];
    for (const cur of frontier) {
      const rows = db
        .prepare(
          `SELECT r.src, r.dst, r.kind, r.provenance, e.name, e.type, e.project_id
           FROM relations r JOIN elements e ON e.eid = r.src
           WHERE r.dst = ? AND r.status = 'active' ${strict ? "AND r.provenance = 'auto'" : ''}`,
        )
        .all(cur) as Array<{
        src: number;
        dst: number;
        kind: string;
        provenance: string;
        name: string;
        type: string;
        project_id: number | null;
      }>;
      for (const r of rows) {
        // 约束元素不是"依赖方"：它是对符号的注解，不参与影响面遍历（P2）
        if (r.type === 'constraint') continue;
        edges.push({ src: r.src, dst: r.dst, kind: r.kind, provenance: r.provenance });
        if (seen.has(r.src)) continue;
        if (nodes.length >= limit) {
          truncated = true;
          continue;
        }
        seen.add(r.src);
        const file = fieldOf(db, r.src, 'file');
        const line = fieldOf(db, r.src, 'line');
        const proj = r.project_id != null ? roots.byProject.get(r.project_id) : null;
        nodes.push({
          eid: r.src,
          name: r.name,
          type: r.type,
          file,
          line: line ? Number(line) : null,
          absPath: proj && file ? path.join(proj.abs, file) : null,
          depth: d,
          via: r.kind,
          provenance: r.provenance,
        });
        next.push(r.src);
      }
    }
    frontier = next;
    if (!frontier.length) break;
  }

  const files = [...new Set(nodes.flatMap((n) => (n.file ? [n.file] : n.type === 'code_module' ? filesFieldOf(db, n.eid) : [])))].sort();

  // P2：受影响元素身上的约束（neighbor：不在你改的点上）
  const constraints: ImpactData['constraints'] = [];
  if (nodes.length) {
    const ph = nodes.map(() => '?').join(',');
    const rows = db
      .prepare(
        `SELECT r.dst, c.eid,
                (SELECT json_extract(value,'$') FROM element_fields WHERE eid=c.eid AND key='kind') kind,
                (SELECT json_extract(value,'$') FROM element_fields WHERE eid=c.eid AND key='statement') statement,
                (SELECT json_extract(value,'$') FROM element_fields WHERE eid=c.eid AND key='site') site,
                (SELECT json_extract(value,'$') FROM element_fields WHERE eid=c.eid AND key='tier') tier,
                (SELECT json_extract(value,'$') FROM element_fields WHERE eid=c.eid AND key='symptom') symptom,
                (SELECT json_extract(value,'$') FROM element_fields WHERE eid=c.eid AND key='commit') commit_hash
         FROM relations r JOIN elements c ON c.eid = r.src AND c.type = 'constraint' AND c.state != 'missing'
         WHERE r.kind = 'references' AND c.deleted_at IS NULL AND r.dst IN (${ph})
         ORDER BY CASE WHEN tier = 'bugfix' THEN 0 ELSE 1 END, r.dst, c.eid
         LIMIT 40`,
      )
      .all(...nodes.map((n) => n.eid)) as Array<{
      dst: number;
      eid: number;
      kind: string | null;
      statement: string | null;
      site: string | null;
      tier: string | null;
      symptom: string | null;
      commit_hash: string | null;
    }>;
    const checks = checkConstraints(
      db,
      rows.map((r) => r.eid),
    );
    const byEid = new Map(nodes.map((n) => [n.eid, n]));
    for (const r of rows.slice(0, 12)) {
      const chk = checks.get(r.eid);
      const on = byEid.get(r.dst);
      constraints.push({
        eid: r.eid,
        kind: r.kind ?? '',
        statement: r.statement ?? '',
        site: r.site ?? '',
        tier: r.tier ?? 'auto',
        ...(r.symptom ? { symptom: r.symptom } : {}),
        ...(r.commit_hash ? { commit: r.commit_hash } : {}),
        state: chk?.state ?? 'unknown',
        ...(chk?.note ? { note: chk.note } : {}),
        on: on?.name ?? '?',
        onDepth: on?.depth ?? 0,
      });
    }
  }

  // 共享值整体：根所在的 zone 里、不调用根的其余参与者（impact 的 calls 边看不到它们）
  const nodeNames = new Set(nodes.map((n) => n.name));
  const zones: ImpactData['zones'] = [];
  for (const z of zonesOfEid(db, eid)) {
    const seen = new Set<string>();
    const siblings: ImpactData['zones'][number]['siblings'] = [];
    for (const s of z.sites) {
      if (!s.symbol || s.symbol === root.name || s.symbol === '@top' || nodeNames.has(s.symbol)) continue;
      if (seen.has(s.symbol)) continue;
      seen.add(s.symbol);
      siblings.push({
        name: s.symbol,
        file: s.file,
        line: s.line,
        role: s.role,
        ...(s.note ? { note: s.note } : {}),
      });
      if (siblings.length >= 4) break;
    }
    if (siblings.length) {
      zones.push({
        model: z.model,
        label: z.label,
        value: z.value,
        invariant: z.invariant,
        statement: z.statement,
        siblings,
      });
    }
    if (zones.length >= 3) break;
  }

  return {
    root: {
      eid,
      name: root.name,
      type: root.type,
      file: fieldOf(db, eid, 'file'),
      line: (() => {
        const l = fieldOf(db, eid, 'line');
        return l ? Number(l) : null;
      })(),
    },
    depth,
    strict,
    nodes,
    edges,
    files,
    tests: files.filter(isTestFile),
    truncated,
    constraints,
    zones,
  };
}
