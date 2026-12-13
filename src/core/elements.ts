/**
 * 元素服务（M0）：E-号、字段状态机、历史、乐观锁。
 *
 * 原则（设计档 §6/§7/§8）：
 * - eid 只增不复用；ref 是人类可读的稳定 slug，不含行号；
 * - 字段是唯一事实源；每次写入都进 field_history；
 * - AI 只能写 ai_draft，不能自己把字段标成 aligned（D11）；
 * - 冲突返回"可恢复"的结果对象，不抛异常（MCP 层据此给 success-shaped 文本）。
 */

import { appendEvent, nowIso } from '../store/db.js';
import type { SqliteDatabase } from '../store/sqlite.js';
import { checkConstraints } from './constraint-status.js';
import { RELATION_KINDS, type Attention, type AuthorKind, type Evidence, type FieldState, type Origin, type Provenance } from '../types.js';

export interface FieldInput {
  value: unknown;
  evidence?: Evidence[];
  inferred?: boolean;
  state?: FieldState;
}

export interface UpsertInput {
  eid?: number;
  ref?: string;
  type?: string;
  name?: string;
  summary?: string;
  body?: string;
  fields?: Record<string, FieldInput | unknown>;
  aliases?: string[];
  author?: string;
  authorKind: AuthorKind;
  /** 来源标记：抽取器写 extract；AI 写默认 ai；人写默认 human */
  origin?: Origin;
  /** 抽取器专用：已有字段若被人改过（human_edit/ai_confirm/aligned）则保留人的版本 */
  protectHuman?: boolean;
  expectedVersion?: number;
  source?: string;
}

export interface FieldView {
  key: string;
  value: unknown;
  state: FieldState;
  origin: Origin | null;
  inferred: boolean;
  evidence: Evidence[];
  version: number;
  updatedAt: string;
}

export interface ElementCard {
  eid: number;
  ref: string | null;
  type: string;
  name: string;
  summary: string | null;
  body: string | null;
  state: string;
  source: string;
  createdAt: string;
  updatedAt: string;
  alive: boolean;
  /** 请求的是旧编号、已被合并时：目标的 E-号（R19） */
  mergedInto?: number;
  requestedEid?: number;
  fields: FieldView[];
  curation: { key: string; attention: Attention }[];
  relations: { kind: string; otherEid: number; direction: 'out' | 'in' }[];
  /** v5（约束 P0）：挂在这个元素上的约束点（抽取器落点；最多 8 条，L1 事故优先） */
  constraints: Array<{
    eid: number;
    name: string;
    kind: string;
    statement: string;
    site: string;
    confidence: string;
    /** L1＝bugfix（真实事故，最高级）；L2＝auto（自动分析，二级建议） */
    tier?: string;
    /** code/comment/declared/bugfix/infer */
    basis?: string;
    /** 推断候选的验证等级（candidate/repro-verified/test-backed…） */
    verification?: string;
    symptom?: string;
    commit?: string;
    attention?: string;
    /** P1 现行核对：ok＝形态还在；stale＝疑似失效；unknown＝读不到 */
    state?: string;
    note?: string;
    /** P1 谁依赖它：该约束所在符号被 calls 指向的次数 */
    callers?: number;
    /** P1 测试覆盖：test 文件里出现该符号名的位置（≤3） */
    tests?: string[];
    /** P3-2 断言级覆盖：命中行附近有断言的测试位置 */
    testsAssert?: string[];
  }>;
  historyCount: number;
}

export interface MergeInput {
  sources: number[];
  /** group＝用更大的元素把来源包住（来源保留）；absorb＝把来源吸收进来（来源进墓碑） */
  mode?: 'group' | 'absorb';
  targetEid?: number;
  name?: string;
  type?: string;
  note?: string;
  author?: string;
}

export type Result<T> =
  | { ok: true; data: T }
  | { ok: false; reason: string; hint: string; extra?: Record<string, unknown> };

interface ElementRow {
  eid: number;
  ref: string | null;
  type: string;
  name: string;
  summary: string | null;
  body: string | null;
  state: string;
  source: string;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

interface FieldRow {
  eid: number;
  key: string;
  value: string | null;
  state: string;
  origin: string | null;
  inferred: number;
  evidence: string | null;
  version: number;
  updated_at: string;
  author: string | null;
  author_kind: string | null;
}

export class ElementService {
  constructor(private readonly db: SqliteDatabase) {}

  static openType = 0;

  // ---------- 读 ----------

  get(refOrEid: number | string, includeBody = true): Result<ElementCard> {
    const row = this.findRow(refOrEid);
    if (!row) {
      return {
        ok: false,
        reason: 'not_found',
        hint: `没有 ${refOrEid} 这个元素。用 element_search 找名字/编号；或 element_upsert 新建。`,
      };
    }
    const { row: target, fromEid } = this.followTombstone(row);
    const card = this.card(target, includeBody);
    if (fromEid != null) {
      card.mergedInto = target.eid;
      card.requestedEid = fromEid;
    }
    return { ok: true, data: card };
  }

  search(query: string, opts: { type?: string; state?: string; tier?: string; limit?: number } = {}): Result<Array<Pick<ElementCard, 'eid' | 'ref' | 'type' | 'name' | 'summary' | 'state' | 'updatedAt'>>> {
    const limit = Math.max(1, Math.min(50, opts.limit ?? 10));
    const like = `%${query.replace(/[%_]/g, (m) => '\\' + m)}%`;
    const where: string[] = [
      `(e.name LIKE ? ESCAPE '\\' OR e.ref LIKE ? ESCAPE '\\' OR e.summary LIKE ? ESCAPE '\\'
        OR EXISTS (SELECT 1 FROM element_aliases a WHERE a.eid = e.eid AND a.alias LIKE ? ESCAPE '\\'))`,
    ];
    const params: unknown[] = [like, like, like, like];
    if (opts.type) {
      where.push('e.type = ?');
      params.push(opts.type);
    }
    if (opts.state) {
      where.push('e.state = ?');
      params.push(opts.state);
    }
    if (opts.tier) {
      const t = opts.tier;
      if (t === 'bugfix') {
        where.push(`(SELECT json_extract(value,'$') FROM element_fields WHERE eid=e.eid AND key='tier')='bugfix'`);
      } else if (t === 'infer') {
        where.push(`(SELECT json_extract(value,'$') FROM element_fields WHERE eid=e.eid AND key='basis')='infer'`);
      } else if (t === 'declared') {
        where.push(`(SELECT json_extract(value,'$') FROM element_fields WHERE eid=e.eid AND key='basis')='declared'`);
      } else if (t === 'auto') {
        where.push(
          `COALESCE((SELECT json_extract(value,'$') FROM element_fields WHERE eid=e.eid AND key='tier'),'auto')='auto'
           AND COALESCE((SELECT json_extract(value,'$') FROM element_fields WHERE eid=e.eid AND key='basis'),'') NOT IN ('infer','declared')`,
        );
      }
    }
    params.push(limit);
    const rows = this.db
      .prepare(
        `SELECT e.eid, e.ref, e.type, e.name, e.summary, e.state, e.updated_at
         FROM elements e
         WHERE e.deleted_at IS NULL
           AND e.eid NOT IN (SELECT eid FROM element_tombstones)
           AND ${where.join(' AND ')}
         ORDER BY e.updated_at DESC LIMIT ?`,
      )
      .all(...params) as Array<{
      eid: number;
      ref: string | null;
      type: string;
      name: string;
      summary: string | null;
      state: string;
      updated_at: string;
    }>;
    return {
      ok: true,
      data: rows.map((r) => ({
        eid: r.eid,
        ref: r.ref,
        type: r.type,
        name: r.name,
        summary: r.summary,
        state: r.state,
        updatedAt: r.updated_at,
      })),
    };
  }

  // ---------- 写 ----------

  upsert(input: UpsertInput): Result<ElementCard> {
    /**
     * 必填先说人话（2026-10-27 晚，体感）：以前漏 `authorKind` 会一路走到 SQLite 参数绑定，
     * 报一句 `Provided value cannot be bound to SQLite parameter 5`——完全看不出缺什么。
     * 这里就地拦下，并给出"给了 author 就按它推"的兜底（author=agent/human）。
     */
    if (!input.authorKind) {
      const inferred = input.author ? (input.author === 'agent' ? 'agent' : 'human') : null;
      if (!inferred) {
        return {
          ok: false,
          reason: 'missing_author_kind',
          hint:
            'upsert 必须给 authorKind（agent|human）——它是字段状态机的依据（D11：agent 只能写 ai_draft，aligned 只有人能拍）。' +
            '临时脚本/断言夹具里最常漏这一项：`svc.upsert({ authorKind: "agent", type, name, fields })`。',
        };
      }
      input = { ...input, authorKind: inferred };
    }
    const kind: AuthorKind = input.authorKind;
    if (kind === 'agent') {
      // D11：AI 不能自己盖章
      const wantsConfirm = Object.values(input.fields ?? {}).some(
        (f) => typeof f === 'object' && f !== null && 'state' in f && (f as FieldInput).state === 'aligned',
      );
      if (wantsConfirm) {
        return {
          ok: false,
          reason: 'agent_cannot_align',
          hint: 'aligned 只能由人确认（field 状态机 §8.2 / D11）。你写 ai_draft，把核对结论放 field_confirm（后续版本）。',
        };
      }
    }

    const tx = this.db.transaction(() => {
      const existing = input.eid ?? input.ref ? this.findRow(input.eid ?? input.ref!) : null;
      if (existing) return this.updateExisting(existing, input);

      // 新建
      const type = input.type;
      const name = input.name;
      if (!type || !name) {
        return {
          ok: false as const,
          reason: 'missing_type_or_name',
          hint: '新建元素需要 type 与 name（例：type="mcp_server", name="example-mcp-server"）。',
        };
      }
      const known = this.db.prepare('SELECT 1 FROM element_types WHERE type = ?').get(type);
      if (!known) {
        const types = (this.db.prepare('SELECT type FROM element_types ORDER BY type').all() as Array<{ type: string }>)
          .map((r) => r.type)
          .join(', ');
        return {
          ok: false as const,
          reason: 'unknown_type',
          hint: `未知类型 ${type}。可用：${types}（新类型可由人注册，AI 不擅自造类型）。`,
        };
      }
      const at = nowIso();
      const r = this.db
        .prepare(
          `INSERT INTO elements (ref, type, name, summary, body, state, source, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 'draft', ?, ?, ?)`,
        )
        .run(
          input.ref ?? null,
          type,
          name,
          input.summary ?? null,
          input.body ?? null,
          input.source ?? (kind === 'agent' ? 'ai' : 'manual'),
          at,
          at,
        );
      const eid = Number(r.lastInsertRowid);
      // ref 缺省：type:slug；冲突则带 eid 后缀（保证稳定且唯一）
      let ref = input.ref ?? `${type}:${slug(name)}`;
      const clash = this.db.prepare('SELECT eid FROM elements WHERE ref = ? AND eid <> ?').get(ref, eid);
      if (clash) ref = `${ref}-${eid}`;
      this.db.prepare('UPDATE elements SET ref = ? WHERE eid = ?').run(ref, eid);
      for (const a of input.aliases ?? []) {
        this.db.prepare('INSERT OR IGNORE INTO element_aliases (eid, alias) VALUES (?, ?)').run(eid, a);
      }
      const row = this.findRow(eid)!;
      if (input.fields) this.writeFieldsMerge(row, input);
      appendEvent(this.db, 'element.created', { eid, type, name, ref });
      const fresh = this.findRow(eid)!;
      return { ok: true as const, data: this.card(fresh, true) };
    });

    const out = tx();
    return out;
  }

  private updateExisting(existing: ElementRow, input: UpsertInput): Result<ElementCard> {
    if (input.expectedVersion != null) {
      const maxV = this.db
        .prepare('SELECT MAX(version) v FROM element_fields WHERE eid = ?')
        .get(existing.eid) as { v: number | null };
      if ((maxV.v ?? 0) !== input.expectedVersion) {
        return {
          ok: false,
          reason: 'version_conflict',
          hint: `元素已变（当前字段水位 ${maxV.v ?? 0}，你基于 ${input.expectedVersion}）。重新 element_get 再改；不要覆盖别人的修改。`,
          extra: { currentVersion: maxV.v ?? 0 },
        };
      }
    }
    // 复推禁令（E-2470）：用户 hidden 的信息，agent 不能再写——先问"要恢复吗"，恢复后才写。
    // 抽取器（origin=extract）不受限：它本来就不会覆盖 human 字段，且不该被裁剪挡住。
    if (input.authorKind === 'agent' && input.origin !== 'extract' && input.fields) {
      const hidden = Object.keys(input.fields).filter((k) =>
        this.db
          .prepare("SELECT 1 FROM element_curation WHERE eid = ? AND key IN (?, '*') AND attention = 'hidden'")
          .get(existing.eid, k),
      );
      if (hidden.length) {
        return {
          ok: false,
          reason: 'hidden_field',
          hint: `E-${existing.eid}.${hidden.join(',')} 已被用户隐藏（显示层裁剪）：先问"这条之前被隐藏了，要恢复吗"；确认后用 curation_set(attention=normal) 恢复，再写。不恢复就不写。`,
        };
      }
    }
    const at = nowIso();
    const sets: string[] = [];
    const params: unknown[] = [];
    // P0 幂等：只在真变化时写列；抽取重跑传同样的 summary/body 不再刷 updated_at
    if (input.name != null && input.name !== existing.name) {
      sets.push('name = ?');
      params.push(input.name);
    }
    if (input.summary != null && input.summary !== (existing.summary ?? null)) {
      sets.push('summary = ?');
      params.push(input.summary);
    }
    if (input.body != null && input.body !== (existing.body ?? null)) {
      sets.push('body = ?');
      params.push(input.body);
    }
    if (sets.length) {
      params.push(at, existing.eid);
      this.db.prepare(`UPDATE elements SET ${sets.join(', ')}, updated_at = ? WHERE eid = ?`).run(...params);
    }
    const wrote = input.fields ? this.writeFieldsMerge(this.findRow(existing.eid)!, input) : 0;
    // 没写列也没写字段 → 不落事件（否则一次抽取重跑就把 events / 最近变更刷满噪声）
    if (sets.length || wrote > 0) {
      // 只改了字段时也把元素标成"刚动过"：overview 的 recent / brief 的 hot 都靠 updated_at 排序
      if (!sets.length) this.db.prepare('UPDATE elements SET updated_at = ? WHERE eid = ?').run(at, existing.eid);
      appendEvent(this.db, 'element.updated', {
        eid: existing.eid,
        fields: wrote > 0 ? Object.keys(input.fields ?? {}) : [],
        changed: wrote,
      });
    }
    return { ok: true, data: this.card(this.findRow(existing.eid)!, true) };
  }

  private writeFieldsMerge(row: ElementRow, input: UpsertInput): number {
    const at = nowIso();
    let wrote = 0;
    for (const [key, raw] of Object.entries(input.fields ?? {})) {
      const f: FieldInput =
        raw !== null && typeof raw === 'object' && 'value' in (raw as object)
          ? (raw as FieldInput)
          : { value: raw };
      const cur = this.db.prepare('SELECT * FROM element_fields WHERE eid = ? AND key = ?').get(row.eid, key) as
        | FieldRow
        | undefined;
      if (input.protectHuman && cur && ['human_edit', 'ai_confirm', 'aligned'].includes(cur.state)) {
        // 人改过/确认过的信息，抽取器不覆盖（§8.2 状态机）
        continue;
      }
      const valueJson = JSON.stringify(f.value ?? null);
      const evidenceJson = JSON.stringify(f.evidence ?? []);
      const inferredNum = f.inferred ? 1 : 0;
      // P0 幂等：值/证据/inferred 都没变、且没要求改状态 → 不写、不 bump 版本、不记历史、不刷 updated_at。
      // 这是 `field_history` 67% 同值噪声（before=13 after=13）的根因；也让抽取重跑真正变成 no-op。
      if (
        f.state == null &&
        cur &&
        cur.value === valueJson &&
        (cur.evidence ?? '[]') === evidenceJson &&
        cur.inferred === inferredNum
      ) {
        continue;
      }
      const state: FieldState = f.state ?? (input.authorKind === 'agent' || input.origin === 'extract' ? 'ai_draft' : 'human_edit');
      const origin: Origin = input.origin ?? (input.authorKind === 'agent' ? 'ai' : 'human');
      const version = (cur?.version ?? 0) + 1;
      this.db
        .prepare(
          `INSERT INTO element_fields (eid, key, value, state, author, author_kind, origin, inferred, evidence, version, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(eid, key) DO UPDATE SET
             value = excluded.value, state = excluded.state, author = excluded.author,
             author_kind = excluded.author_kind, origin = excluded.origin, inferred = excluded.inferred,
             evidence = excluded.evidence, version = excluded.version, updated_at = excluded.updated_at`,
        )
        .run(
          row.eid,
          key,
          valueJson,
          state,
          input.author ?? input.authorKind,
          input.authorKind,
          origin,
          f.inferred ? 1 : 0,
          JSON.stringify(f.evidence ?? []),
          version,
          at,
        );
      this.db
        .prepare(
          `INSERT INTO field_history (eid, key, version, before, after, state_after, author, author_kind, at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(row.eid, key, version, cur?.value ?? null, valueJson, state, input.author ?? input.authorKind, input.authorKind, at);
      wrote++;
    }
    return wrote;
  }

  /** Ego 邻域（L2）：1–2 跳子图，给 AI 与 UI 共用 */
  ego(eid: number, hops = 1): Result<{
    root: number;
    nodes: Array<{ eid: number; type: string; name: string; state: string }>;
    edges: Array<{ src: number; dst: number; kind: string; provenance: string }>;
    truncated: boolean;
  }> {
    const root = this.findRow(eid);
    if (!root) return { ok: false, reason: 'not_found', hint: `没有 E-${eid}。` };
    const seenNodes = new Set<number>([eid]);
    const edges = new Map<string, { src: number; dst: number; kind: string; provenance: string }>();
    let frontier = [eid];
    const LIMIT = 60;
    let truncated = false;
    for (let h = 0; h < Math.max(1, Math.min(2, hops)); h++) {
      const next: number[] = [];
      for (const cur of frontier) {
        const rows = this.db
          .prepare(
            `SELECT src, dst, kind, provenance FROM relations
             WHERE src = ? OR dst = ? ORDER BY kind LIMIT 40`,
          )
          .all(cur, cur) as Array<{ src: number; dst: number; kind: string; provenance: string }>;
        for (const r of rows) {
          const other = r.src === cur ? r.dst : r.src;
          edges.set(`${r.src}|${r.dst}|${r.kind}`, r);
          if (!seenNodes.has(other)) {
            if (seenNodes.size >= LIMIT) {
              truncated = true;
              continue;
            }
            seenNodes.add(other);
            next.push(other);
          }
        }
      }
      frontier = next;
      if (!frontier.length) break;
    }
    const nodes = [...seenNodes].map((id) => {
      const r = this.findRow(id)!;
      return { eid: r.eid, type: r.type, name: r.name, state: r.state };
    });
    return { ok: true, data: { root: eid, nodes, edges: [...edges.values()], truncated } };
  }

  // ---------- 关系（可编辑画布：人/agent 手工连线，走同一套校验） ----------

  /**
   * 建一条关系。UI 连线默认 provenance=manual（代码推不出的语义边，§11.5）。
   * kind 必须在白名单里；两端必须存活；重复 (src,dst,kind) 只更新 note，不报错。
   */
  link(input: {
    src: number | string;
    dst: number | string;
    kind: string;
    provenance?: Provenance;
    label?: string;
    note?: string;
    author?: string;
    authorKind?: AuthorKind;
  }): Result<{ src: number; dst: number; kind: string }> {
    const a = this.findRow(input.src);
    if (!a) return { ok: false, reason: 'not_found', hint: `起点 ${input.src} 不存在。先 element_search 核对。` };
    const b = this.findRow(input.dst);
    if (!b) return { ok: false, reason: 'not_found', hint: `终点 ${input.dst} 不存在。先 element_search 核对。` };
    if (!(RELATION_KINDS as readonly string[]).includes(input.kind)) {
      return { ok: false, reason: 'unknown_kind', hint: `关系 kind 必须是：${RELATION_KINDS.join(', ')}。` };
    }
    if (a.eid === b.eid) return { ok: false, reason: 'self_link', hint: '不能连到自己。' };
    const at = nowIso();
    const prov: Provenance = input.provenance ?? 'manual';
    // P0 幂等：同一条边、同样的 label/note/provenance、且已 active → 不重写、不落事件
    const cur = this.db
      .prepare('SELECT label, note, provenance, status FROM relations WHERE src = ? AND dst = ? AND kind = ?')
      .get(a.eid, b.eid, input.kind) as
      | { label: string | null; note: string | null; provenance: string; status: string }
      | undefined;
    if (
      cur &&
      cur.status === 'active' &&
      cur.provenance === prov &&
      cur.label === (input.label ?? null) &&
      cur.note === (input.note ?? null)
    ) {
      return { ok: true, data: { src: a.eid, dst: b.eid, kind: input.kind } };
    }
    this.db
      .prepare(
        `INSERT INTO relations (src, dst, kind, label, provenance, status, note, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?)
         ON CONFLICT(src, dst, kind) DO UPDATE SET label = COALESCE(excluded.label, label), note = COALESCE(excluded.note, note), status = 'active'`,
      )
      .run(a.eid, b.eid, input.kind, input.label ?? null, prov, input.note ?? null, input.author ?? input.authorKind ?? 'user', at);
    appendEvent(this.db, 'relation.created', { src: a.eid, dst: b.eid, kind: input.kind, provenance: prov });
    return { ok: true, data: { src: a.eid, dst: b.eid, kind: input.kind } };
  }

  unlink(src: number | string, dst: number | string, kind: string): Result<{ removed: number }> {
    const a = this.findRow(src);
    const b = this.findRow(dst);
    if (!a || !b) return { ok: false, reason: 'not_found', hint: '端点不存在。' };
    const r = this.db.prepare('DELETE FROM relations WHERE src = ? AND dst = ? AND kind = ?').run(a.eid, b.eid, kind);
    appendEvent(this.db, 'relation.deleted', { src: a.eid, dst: b.eid, kind });
    return { ok: true, data: { removed: r.changes } };
  }

  /** 按连线 id（L-n）删除 */
  removeEdgeById(id: number): Result<{ removed: number }> {
    const row = this.db.prepare('SELECT id, src, dst, kind FROM relations WHERE id = ?').get(id) as
      | { id: number; src: number; dst: number; kind: string }
      | undefined;
    if (!row) return { ok: false, reason: 'not_found', hint: `没有 L-${id} 这条连线。` };
    const r = this.db.prepare('DELETE FROM relations WHERE id = ?').run(id);
    appendEvent(this.db, 'relation.deleted', { id, src: row.src, dst: row.dst, kind: row.kind });
    return { ok: true, data: { removed: r.changes } };
  }

  /** 更新连线的作用描述（note）与短标签（label） */
  setEdge(id: number, patch: { label?: string | null; note?: string | null }): Result<{ id: number }> {
    const row = this.db.prepare('SELECT id FROM relations WHERE id = ?').get(id) as { id: number } | undefined;
    if (!row) return { ok: false, reason: 'not_found', hint: `没有 L-${id} 这条连线。` };
    const sets: string[] = [];
    const params: unknown[] = [];
    if (patch.label !== undefined) {
      sets.push('label = ?');
      params.push(patch.label || null);
    }
    if (patch.note !== undefined) {
      sets.push('note = ?');
      params.push(patch.note || null);
    }
    if (sets.length) {
      params.push(id);
      this.db.prepare(`UPDATE relations SET ${sets.join(', ')} WHERE id = ?`).run(...params);
      appendEvent(this.db, 'relation.updated', { id, ...patch });
    }
    return { ok: true, data: { id } };
  }

  /** 裁剪（R15）：隐藏/淡化只影响显示，不删数据。key='*'＝整个元素 */
  setCuration(eid: number, attention: Attention, key = '*', note?: string): Result<{ eid: number; attention: string }> {
    const row = this.findRow(eid);
    if (!row) return { ok: false, reason: 'not_found', hint: `没有 E-${eid}。` };
    if (!['watch', 'normal', 'muted', 'hidden'].includes(attention)) {
      return { ok: false, reason: 'bad_attention', hint: 'attention 只能是 watch/normal/muted/hidden。' };
    }
    if (attention === 'normal') {
      this.db.prepare('DELETE FROM element_curation WHERE eid = ? AND key = ?').run(eid, key);
    } else {
      this.db
        .prepare(
          `INSERT INTO element_curation (eid, key, attention, note, at, by) VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(eid, key) DO UPDATE SET attention = excluded.attention, note = excluded.note, at = excluded.at, by = excluded.by`,
        )
        .run(eid, key, attention, note ?? null, nowIso(), 'user');
    }
    appendEvent(this.db, 'element.curated', { eid, key, attention });
    return { ok: true, data: { eid, attention } };
  }

  // ---------- 合并（R19：人的结构裁剪） ----------

  /**
   * 把多个来源并成一个目标元素。
   * - 不给 targetEid：新建一个元素（type/name 必须给）；
   * - 来源：别名并入目标、关系重定向到目标、缺失字段复制、墓碑记录 successor；
   * - 旧编号仍可用：element_get 会跳转到目标并标 mergedInto；
   * - 不能撤销成"完全原样"：只记 merge log，边回指关系需人工恢复（§8.8）。
   */
  merge(input: MergeInput): Result<ElementCard> {
    const sources = [...new Set(input.sources)].filter((n) => Number.isInteger(n) && n > 0);
    if (sources.length < 2) {
      return { ok: false, reason: 'merge_needs_two', hint: '合并至少两个元素：codemap merge E-3 E-4 --name 新名字。' };
    }
    const rows = sources.map((e) => this.findRow(e));
    if (rows.some((r) => !r)) {
      const missing = sources.filter((e, i) => !rows[i]).map((e) => `E-${e}`).join('、');
      return { ok: false, reason: 'not_found', hint: `来源不存在：${missing}。先 element_search 核对编号。` };
    }
    const at = nowIso();
    const mode = input.mode ?? 'group';
    if (mode === 'group') return this.groupMerge(rows as ElementRow[], input, at);

    const tx = this.db.transaction(() => {
      let target: ElementRow;
      if (input.targetEid) {
        const t = this.findRow(input.targetEid);
        if (!t) return { ok: false as const, reason: 'not_found', hint: `目标 E-${input.targetEid} 不存在。` };
        target = t;
      } else {
        const type = input.type ?? rows[0]!.type;
        const name = input.name;
        if (!name) {
          return { ok: false as const, reason: 'merge_needs_name', hint: '新建合并目标要给 --name（例：自我迭代-经验和坑）。' };
        }
        const known = this.db.prepare('SELECT 1 FROM element_types WHERE type = ?').get(type);
        if (!known) return { ok: false as const, reason: 'unknown_type', hint: `未知类型 ${type}。` };
        const r = this.db
          .prepare(
            `INSERT INTO elements (ref, type, name, state, source, created_at, updated_at)
             VALUES (?, ?, ?, 'draft', 'human', ?, ?)`,
          )
          .run(null, type, name, at, at);
        const newEid = Number(r.lastInsertRowid);
        const ref = `${type}:${slug(name)}`;
        const clash = this.db.prepare('SELECT eid FROM elements WHERE ref = ? AND eid <> ?').get(ref, newEid);
        this.db.prepare('UPDATE elements SET ref = ? WHERE eid = ?').run(clash ? `${ref}-${newEid}` : ref, newEid);
        target = this.findRow(newEid)!;
      }
      if (input.name) this.db.prepare('UPDATE elements SET name = ?, updated_at = ? WHERE eid = ?').run(input.name, at, target.eid);
      if (input.type) this.db.prepare('UPDATE elements SET type = ?, updated_at = ? WHERE eid = ?').run(input.type, at, target.eid);

      const tkeys = new Set(
        (this.db.prepare('SELECT key, value FROM element_fields WHERE eid = ?').all(target.eid) as Array<{
          key: string;
          value: string;
        }>).map((f) => f.key),
      );
      const targetVals = new Map(
        (this.db.prepare('SELECT key, value FROM element_fields WHERE eid = ?').all(target.eid) as Array<{
          key: string;
          value: string;
        }>).map((f) => [f.key, f.value]),
      );
      const conflicts: string[] = [];
      const merged: number[] = [];

      for (const src of rows as ElementRow[]) {
        if (src.eid === target.eid) continue;
        merged.push(src.eid);

        // 关系重定向（OR IGNORE 处理 UNIQUE 冲突；残留的重复边丢弃）
        const relCount = (this.db.prepare('SELECT COUNT(*) c FROM relations WHERE src = ? OR dst = ?').get(src.eid, src.eid) as { c: number }).c;
        this.db.prepare('UPDATE OR IGNORE relations SET src = ? WHERE src = ?').run(target.eid, src.eid);
        this.db.prepare('DELETE FROM relations WHERE src = ?').run(src.eid);
        this.db.prepare('UPDATE OR IGNORE relations SET dst = ? WHERE dst = ?').run(target.eid, src.eid);
        this.db.prepare('DELETE FROM relations WHERE dst = ?').run(src.eid);
        this.db.prepare('DELETE FROM relations WHERE src = ? AND dst = ?').run(target.eid, target.eid);

        // 别名：旧名字可搜到目标
        this.db.prepare('INSERT OR IGNORE INTO element_aliases (eid, alias) VALUES (?, ?)').run(target.eid, src.name);
        if (src.ref) this.db.prepare('INSERT OR IGNORE INTO element_aliases (eid, alias) VALUES (?, ?)').run(target.eid, src.ref);

        // 字段：目标缺的复制过来；冲突记下来（不覆盖目标）
        const srcFields = this.db.prepare('SELECT * FROM element_fields WHERE eid = ?').all(src.eid) as FieldRow[];
        for (const f of srcFields) {
          if (tkeys.has(f.key)) {
            if (targetVals.get(f.key) !== f.value) conflicts.push(`${f.key}@E-${src.eid}`);
            continue;
          }
          this.db
            .prepare(
              `INSERT INTO element_fields (eid, key, value, state, author, author_kind, origin, inferred, evidence, version, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
            )
            .run(
              target.eid, f.key, f.value, f.state, f.author, f.author_kind,
              f.origin, f.inferred, f.evidence, at,
            );
          this.db
            .prepare(
              `INSERT INTO field_history (eid, key, version, before, after, state_after, author, author_kind, at, note)
               VALUES (?, ?, 1, NULL, ?, ?, ?, ?, ?, ?)`,
            )
            .run(target.eid, f.key, f.value, f.state, 'merge', 'human', at, `merged from E-${src.eid}`);
          tkeys.add(f.key);
        }

        // 墓碑：旧编号 → 目标
        this.db
          .prepare('INSERT OR REPLACE INTO element_tombstones (eid, ref, reason, successor, at) VALUES (?, ?, ?, ?, ?)')
          .run(src.eid, src.ref, 'merged', String(target.eid), at);

        appendEvent(this.db, 'element.merged', { from: src.eid, into: target.eid, relations: relCount, conflicts });
      }

      this.db
        .prepare('INSERT INTO element_merges (target_eid, sources, name, type, note, at, by) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(
          target.eid,
          JSON.stringify(merged),
          input.name ?? null,
          input.type ?? null,
          JSON.stringify({ mode: 'absorb', note: input.note ?? null, conflicts }),
          at,
          input.author ?? 'user',
        );

      this.db.prepare('UPDATE elements SET updated_at = ? WHERE eid = ?').run(at, target.eid);
      return { ok: true as const, data: this.card(this.findRow(target.eid)!, true) };
    });
    return tx();
  }

  /**
   * 包住式合并（R19 group）：建一个更大的元素，用 `groups` 边把来源包在里面。
   * 来源元素保留（可单独访问/引用），只是默认视图里被父遮住；可 ungroup 还原。
   */
  private groupMerge(rows: ElementRow[], input: MergeInput, at: string): Result<ElementCard> {
    if (input.targetEid && rows.some((r) => r.eid === input.targetEid)) {
      return { ok: false, reason: 'group_target_is_source', hint: '包住式合并要新建一个父元素；把已有元素当目标请用 --mode absorb。' };
    }
    const tx = this.db.transaction(() => {
      let target: ElementRow;
      if (input.targetEid) {
        const t = this.findRow(input.targetEid);
        if (!t) return { ok: false as const, reason: 'not_found', hint: `目标 E-${input.targetEid} 不存在。` };
        target = t;
      } else {
        const sameType = rows.every((r) => r.type === rows[0]!.type);
        const type = input.type ?? (sameType ? rows[0]!.type : 'plugin');
        const name = input.name;
        if (!name) return { ok: false as const, reason: 'merge_needs_name', hint: '包住式合并要给 --name（例：自我迭代-经验和坑）。' };
        const known = this.db.prepare('SELECT 1 FROM element_types WHERE type = ?').get(type);
        if (!known) return { ok: false as const, reason: 'unknown_type', hint: `未知类型 ${type}。` };
        const r = this.db
          .prepare(
            `INSERT INTO elements (ref, type, name, state, source, created_at, updated_at)
             VALUES (?, ?, ?, 'draft', 'human', ?, ?)`,
          )
          .run(null, type, name, at, at);
        const newEid = Number(r.lastInsertRowid);
        const ref = `${type}:${slug(name)}`;
        const clash = this.db.prepare('SELECT eid FROM elements WHERE ref = ? AND eid <> ?').get(ref, newEid);
        this.db.prepare('UPDATE elements SET ref = ? WHERE eid = ?').run(clash ? `${ref}-${newEid}` : ref, newEid);
        target = this.findRow(newEid)!;
      }

      const ins = this.db.prepare(
        `INSERT OR IGNORE INTO relations (src, dst, kind, provenance, status, note, created_at)
         VALUES (?, ?, 'groups', 'manual', 'active', ?, ?)`,
      );
      for (const src of rows) {
        if (src.eid === target.eid) continue;
        ins.run(target.eid, src.eid, input.note ?? null, at);
      }
      this.db
        .prepare('INSERT INTO element_merges (target_eid, sources, name, type, note, at, by) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(
          target.eid,
          JSON.stringify(rows.filter((r) => r.eid !== target.eid).map((r) => r.eid)),
          input.name ?? null,
          input.type ?? null,
          JSON.stringify({ mode: 'group', note: input.note ?? null }),
          at,
          input.author ?? 'user',
        );
      appendEvent(this.db, 'element.grouped', { parent: target.eid, children: rows.map((r) => r.eid) });
      return { ok: true as const, data: this.card(this.findRow(target.eid)!, true) };
    });
    return tx();
  }

  /** 拆开包住式合并：删 groups 边、父进墓碑（无 successor），子恢复单独显示。 */
  ungroup(parentEid: number): Result<{ parent: number; children: number[] }> {
    const parent = this.findRow(parentEid);
    if (!parent) return { ok: false, reason: 'not_found', hint: `没有 E-${parentEid}。` };
    const children = this.db
      .prepare("SELECT dst FROM relations WHERE src = ? AND kind = 'groups'")
      .all(parentEid) as Array<{ dst: number }>;
    if (!children.length) return { ok: false, reason: 'not_a_group', hint: `E-${parentEid} 不是包住式合并的父元素。` };
    const at = nowIso();
    const tx = this.db.transaction(() => {
      this.db.prepare("DELETE FROM relations WHERE src = ? AND kind = 'groups'").run(parentEid);
      this.db
        .prepare('INSERT OR REPLACE INTO element_tombstones (eid, ref, reason, successor, at) VALUES (?, ?, ?, NULL, ?)')
        .run(parentEid, parent.ref, 'ungrouped', at);
      appendEvent(this.db, 'element.ungrouped', { parent: parentEid, children: children.map((c) => c.dst) });
      return { ok: true as const, data: { parent: parentEid, children: children.map((c) => c.dst) } };
    });
    return tx();
  }

  // ---------- 内部 ----------

  /** 跟随墓碑 successor 链（合并后旧编号仍能取到目标） */
  private followTombstone(row: ElementRow): { row: ElementRow; fromEid?: number } {
    let cur = row;
    let fromEid: number | undefined;
    for (let i = 0; i < 5; i++) {
      const t = this.db.prepare('SELECT successor FROM element_tombstones WHERE eid = ?').get(cur.eid) as
        | { successor: string | null }
        | undefined;
      const nextId = t?.successor ? Number(t.successor) : null;
      if (!nextId) break;
      const next = this.db.prepare('SELECT * FROM elements WHERE eid = ?').get(nextId) as ElementRow | undefined;
      if (!next) break;
      if (fromEid == null) fromEid = cur.eid;
      cur = next;
    }
    return { row: cur, fromEid };
  }

  private findRow(refOrEid: number | string): ElementRow | undefined {
    if (typeof refOrEid === 'number') {
      return this.db
        .prepare('SELECT * FROM elements WHERE eid = ? AND deleted_at IS NULL')
        .get(refOrEid) as ElementRow | undefined;
    }
    const direct = this.db
      .prepare('SELECT * FROM elements WHERE ref = ? AND deleted_at IS NULL')
      .get(refOrEid) as ElementRow | undefined;
    if (direct) return direct;
    // 支持 "E-12" / "12" / 别名
    const m = /^(?:E-?)?(\d+)$/i.exec(refOrEid.trim());
    if (m) {
      const byId = this.db
        .prepare('SELECT * FROM elements WHERE eid = ? AND deleted_at IS NULL')
        .get(Number(m[1])) as ElementRow | undefined;
      if (byId) return byId;
    }
    const byAlias = this.db
      .prepare(
        `SELECT e.* FROM elements e JOIN element_aliases a ON a.eid = e.eid
         WHERE a.alias = ? AND e.deleted_at IS NULL LIMIT 1`,
      )
      .get(refOrEid) as ElementRow | undefined;
    return byAlias;
  }

  private card(row: ElementRow, includeBody: boolean): ElementCard {
    const fields = this.db
      .prepare('SELECT * FROM element_fields WHERE eid = ? ORDER BY key')
      .all(row.eid) as FieldRow[];
    const cur = this.db
      .prepare('SELECT key, attention FROM element_curation WHERE eid = ? ORDER BY key')
      .all(row.eid) as Array<{ key: string; attention: Attention }>;
    const rel = this.db
      .prepare(
        `SELECT kind, src, dst FROM relations WHERE src = ? OR dst = ?
         ORDER BY kind LIMIT 50`,
      )
      .all(row.eid, row.eid) as Array<{ kind: string; src: number; dst: number }>;
    const hc = this.db
      .prepare('SELECT COUNT(*) c FROM field_history WHERE eid = ?')
      .get(row.eid) as { c: number };
    const cons = this.db
      .prepare(
        `SELECT c.eid, c.name,
                (SELECT json_extract(value,'$') FROM element_fields WHERE eid=c.eid AND key='kind') kind,
                (SELECT json_extract(value,'$') FROM element_fields WHERE eid=c.eid AND key='statement') statement,
                (SELECT json_extract(value,'$') FROM element_fields WHERE eid=c.eid AND key='site') site,
                (SELECT json_extract(value,'$') FROM element_fields WHERE eid=c.eid AND key='confidence') confidence,
                (SELECT json_extract(value,'$') FROM element_fields WHERE eid=c.eid AND key='tier') tier,
                (SELECT json_extract(value,'$') FROM element_fields WHERE eid=c.eid AND key='basis') basis,
                (SELECT json_extract(value,'$') FROM element_fields WHERE eid=c.eid AND key='verification') verification,
                (SELECT json_extract(value,'$') FROM element_fields WHERE eid=c.eid AND key='symptom') symptom,
                (SELECT json_extract(value,'$') FROM element_fields WHERE eid=c.eid AND key='commit') commit_hash,
                (SELECT json_extract(value,'$') FROM element_fields WHERE eid=c.eid AND key='attention') attention,
                (SELECT json_extract(value,'$') FROM element_fields WHERE eid=c.eid AND key='symbol_eid') symbol_eid,
                (SELECT json_extract(value,'$') FROM element_fields WHERE eid=c.eid AND key='tests') tests,
                (SELECT json_extract(value,'$') FROM element_fields WHERE eid=c.eid AND key='tests_assert') tests_assert
         FROM relations r JOIN elements c ON c.eid = r.src AND c.type = 'constraint' AND c.state != 'missing'
         WHERE r.dst = ? AND r.kind = 'references' AND c.deleted_at IS NULL
         ORDER BY CASE WHEN tier = 'bugfix' THEN 0 ELSE 1 END, kind, c.eid LIMIT 8`,
      )
      .all(row.eid) as Array<{
      eid: number;
      name: string;
      kind: string | null;
      statement: string | null;
      site: string | null;
      confidence: string | null;
      tier: string | null;
      basis: string | null;
      verification: string | null;
      symptom: string | null;
      commit_hash: string | null;
      attention: string | null;
      symbol_eid: number | null;
      tests: string | null;
      tests_assert: string | null;
    }>;
    const consChecked = checkConstraints(
      this.db,
      cons.map((c) => c.eid),
    );
    const dead = this.db.prepare('SELECT 1 FROM element_tombstones WHERE eid = ?').get(row.eid);
    return {
      eid: row.eid,
      ref: row.ref,
      type: row.type,
      name: row.name,
      summary: row.summary,
      body: includeBody ? row.body : null,
      state: row.state,
      source: row.source,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      alive: !dead && row.state !== 'dead',
      fields: fields.map((f) => ({
        key: f.key,
        value: parseJson(f.value),
        state: f.state as FieldState,
        origin: (f.origin as Origin) ?? null,
        inferred: f.inferred === 1,
        evidence: parseJson(f.evidence) ?? [],
        version: f.version,
        updatedAt: f.updated_at,
      })),
      curation: cur,
      relations: rel.map((r) => ({
        kind: r.kind,
        otherEid: r.src === row.eid ? r.dst : r.src,
        direction: r.src === row.eid ? ('out' as const) : ('in' as const),
      })),
      constraints: cons.map((c) => {
        const chk = consChecked.get(c.eid);
        const callers = c.symbol_eid
          ? ((this.db.prepare("SELECT COUNT(*) n FROM relations WHERE kind = 'calls' AND dst = ?").get(c.symbol_eid) as { n: number }).n ?? 0)
          : 0;
        return {
          eid: c.eid,
          name: c.name,
          kind: c.kind ?? '',
          statement: c.statement ?? '',
          site: c.site ?? '',
          confidence: c.confidence ?? '',
          tier: c.tier ?? 'auto',
          basis: c.basis ?? '',
          verification: c.verification ?? '',
          symptom: c.symptom ?? '',
          commit: c.commit_hash ?? '',
          attention: c.attention ?? '',
          state: chk?.state ?? 'unknown',
          note: chk?.note,
          callers,
          tests: c.tests ? (parseJson<string[]>(c.tests) ?? []) : [],
          testsAssert: c.tests_assert ? (parseJson<string[]>(c.tests_assert) ?? []) : [],
        };
      }),
      historyCount: hc.c,
    };
  }
}

export function slug(s: string): string {
  return s
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80) || 'element';
}

function parseJson<T = unknown>(s: string | null): T | null {
  if (s == null) return null;
  try {
    return JSON.parse(s) as T;
  } catch {
    return null;
  }
}
