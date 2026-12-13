/**
 * 语义腿（E-2473）：2-gram 倒排 + 轻量打分。零 FTS5、零外部模型、确定性可复现。
 *
 * 为什么需要：`element_search` / `code_map` 的词法腿（LIKE）对中文概念句弱——
 * 「同值写入」「多项目清单」这类任务句切词后整段 LIKE 命中不了。这里把
 * 元素名/ref/摘要/body + 少量语义字段值切成 **中文 2-gram + 英文整词**，
 * 查询同样切，按命中 gram 数打分（长度归一），命中 query 原串再加分。
 *
 * 缓存：按 `elements` 的 (count, max(updated_at)) 失效；写操作会刷 updated_at（P0 起）。
 */

import type { SqliteDatabase } from '../store/sqlite.js';

export interface SemHit {
  eid: number;
  score: number;
  name: string;
  type: string;
  snippet: string;
}

interface Doc {
  eid: number;
  name: string;
  type: string;
  text: string;
  grams: Set<string>;
}

interface Index {
  key: string;
  docs: Map<number, Doc>;
  postings: Map<string, Set<number>>;
  at: number;
}

let cache: Index | null = null;

function gramsOf(s: string): string[] {
  const out: string[] = [];
  const runs = s.toLowerCase().match(/[a-z0-9_]+|[\u3400-\u9fff]+/g) ?? [];
  for (const r of runs) {
    if (/[a-z0-9_]/.test(r)) {
      if (r.length >= 2) out.push(r);
    } else if (r.length === 1) {
      out.push(r);
    } else {
      for (let i = 0; i + 2 <= r.length; i++) out.push(r.slice(i, i + 2));
    }
  }
  return out;
}

const SEM_KEYS = "('label_zh','doc','head_doc','description','comment','role','summary','trigger')";

function indexKey(db: SqliteDatabase): string {
  const r = db.prepare("SELECT COUNT(*) c, COALESCE(MAX(updated_at),'') u FROM elements WHERE deleted_at IS NULL").get() as {
    c: number;
    u: string;
  };
  return `${r.c}|${r.u}`;
}

function build(db: SqliteDatabase): Index {
  const docs = new Map<number, Doc>();
  const postings = new Map<string, Set<number>>();
  const add = (eid: number, text: string): void => {
    const doc = docs.get(eid);
    if (doc) doc.text += ' ' + text;
  };

  const eles = db
    .prepare(
      `SELECT eid, name, type, COALESCE(ref,'') ref, COALESCE(summary,'') summary, COALESCE(body,'') body
       FROM elements WHERE deleted_at IS NULL AND eid NOT IN (SELECT eid FROM element_tombstones)`,
    )
    .all() as Array<{ eid: number; name: string; type: string; ref: string; summary: string; body: string }>;
  for (const e of eles) {
    docs.set(e.eid, {
      eid: e.eid,
      name: e.name,
      type: e.type,
      text: `${e.name} ${e.ref} ${e.summary} ${e.body.slice(0, 600)}`,
      grams: new Set(),
    });
  }
  // 语义字段（label/doc/head_doc/…）：只收这些 key，避免把全部 JSON 字段灌进索引
  const fields = db
    .prepare(`SELECT eid, key, value FROM element_fields WHERE length(value) <= 600 AND key IN ${SEM_KEYS}`)
    .all() as Array<{ eid: number; key: string; value: string }>;
  for (const f of fields) {
    add(f.eid, `${f.key} ${f.value.replace(/[\[\]{}"\\n]/g, ' ').slice(0, 300)}`);
  }
  // 统一建 grams 与倒排
  for (const doc of docs.values()) {
    for (const g of gramsOf(doc.text)) {
      doc.grams.add(g);
      let set = postings.get(g);
      if (!set) postings.set(g, (set = new Set()));
      set.add(doc.eid);
    }
  }
  return { key: indexKey(db), docs, postings, at: Date.now() };
}

function indexFor(db: SqliteDatabase): Index {
  const key = indexKey(db);
  if (cache && cache.key === key) return cache;
  cache = build(db);
  return cache;
}

export function clearSemanticCache(): void {
  cache = null;
}

/** 语义检索：返回按分排序的候选（eid 级）。空查询/无命中回 []。 */
export function semanticSearch(
  db: SqliteDatabase,
  query: string,
  opts: { limit?: number; exclude?: Set<number> } = {},
): SemHit[] {
  const q = String(query || '').trim();
  if (!q) return [];
  const idx = indexFor(db);
  const qGrams = [...new Set(gramsOf(q))];
  if (!qGrams.length) return [];
  const hits = new Map<number, number>();
  for (const g of qGrams) {
    const set = idx.postings.get(g);
    if (!set) continue;
    for (const eid of set) hits.set(eid, (hits.get(eid) ?? 0) + 1);
  }
  const qLower = q.toLowerCase();
  const out: SemHit[] = [];
  for (const [eid, hit] of hits) {
    const doc = idx.docs.get(eid);
    if (!doc) continue;
    if (opts.exclude?.has(eid)) continue;
    const norm = 1 + Math.log2(1 + doc.grams.size);
    let score = hit / norm;
    const pos = doc.text.toLowerCase().indexOf(qLower);
    if (pos >= 0) score += 3;
    const at = pos >= 0 ? pos : Math.max(0, doc.text.toLowerCase().indexOf(qGrams[0] ?? ''));
    const snippet = doc.text.slice(Math.max(0, at - 20), at + 50).replace(/\s+/g, ' ').trim();
    out.push({ eid, score: Math.round(score * 100) / 100, name: doc.name, type: doc.type, snippet });
  }
  return out.sort((a, b) => b.score - a.score || a.eid - b.eid).slice(0, Math.max(1, Math.min(20, opts.limit ?? 8)));
}
