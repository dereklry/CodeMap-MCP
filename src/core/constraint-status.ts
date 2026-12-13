/**
 * 约束的**现行状态**（P1）：规则还在，但代码那处已经变了吗？
 *
 * 缘起（2026-10-24 改坏试验）：约束来自注释时，代码被改坏，规则与元素都还在——
 * 读者只会看到"有一条 ORDER"，却不知道**当前代码已经不再满足它**。
 * 这里做一次廉价的现行核对：读该符号当前的行范围，看 kind 对应的形态是否还在。
 *
 * 只做"形态在不在"，不做语义推理：
 *   ok      ＝在该符号范围内仍能看到对应形态（或 POLICY 的原文仍在文件里）
 *   stale   ＝找不到（被删/被改/换位置到符号外——按"疑似失效"报，不判死）
 *   unknown ＝文件读不到（跨项目未纳管/被删）
 */

import path from 'node:path';
import { existsSync } from 'node:fs';
import type { SqliteDatabase } from '../store/sqlite.js';
import { projectRootOf, readLinesCached } from './code-file.js';

export type ConstraintState = 'ok' | 'changed' | 'stale' | 'unknown';

export interface ConstraintCheck {
  state: ConstraintState;
  note?: string;
}

/** kind → 形态（与 constraint-scan 的识别口径对齐；POLICY 走原文比对，不在这张表里） */
const SHAPE_RX: Record<string, RegExp> = {
  ORDER: /\.sort\s*\(|localeCompare/,
  BOUND: /\.slice\(\s*0\s*,|Math\.(min|max)|\bmax[A-Za-z_]*\b/i,
  GUARD: /throw new |if \(!.*\)\s*(return|throw)/,
  VERSION: /expectedVersion|version_conflict|BEGIN IMMEDIATE|journal_mode/i,
  IDEMPOTENT: /INSERT\s+OR\s+(IGNORE|REPLACE)/i,
};
/** 注释行不算"形态还在"：说明写了"排序"，不代表代码还在排 */
const COMMENT_LINE = /^\s*(\/\/+|\*+|\/\*+|#+)/;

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

/**
 * 核对一批约束的现行状态（按 eid）。
 * 读文件有 mtime 缓存；一次回答最多核对 8 条，别在热路径上扫全库。
 */
export function checkConstraints(db: SqliteDatabase, eids: number[]): Map<number, ConstraintCheck> {
  const out = new Map<number, ConstraintCheck>();
  for (const eid of [...new Set(eids)].slice(0, 16)) {
    const kind = field(db, eid, 'kind');
    const site = field(db, eid, 'site');
    const statement = field(db, eid, 'statement');
    const basis = field(db, eid, 'basis');
    const tier = field(db, eid, 'tier');
    // v3 收尾闸（2026-10-26）两个新分支——只对有 status/assertion 新字段的约束生效，老数据路径不变（D32）
    const status = field(db, eid, 'status');
    if (status === 'retired') {
      out.set(eid, { state: 'ok', note: '已 supersede（retired）：不再核对' });
      continue;
    }
    const assertion = field(db, eid, 'assertion');
    if (assertion) {
      const aroot = projectRootOf(db, eid);
      if (aroot && !existsSync(path.join(aroot, assertion))) {
        out.set(eid, { state: 'changed', note: `断言文件消失：${assertion}（有意改约束→codemap constraints supersede；否则补回文件）` });
        continue;
      }
    }
    // L1 事故约束是历史事实：以 commit/repro/test 为准，不拿代码形态去判 stale
    if (tier === 'bugfix' || basis === 'bugfix') {
      out.set(eid, { state: 'unknown', note: '事故约束：以 commit/repro/test 为准，不做形态核对' });
      continue;
    }
    // L2 推断候选（constraint_infer）与 FRAME/PRIORITY 等新类：还没有形态核对规则，别假装 ok
    if (basis === 'infer' || (kind && !SHAPE_RX[kind] && kind !== 'POLICY')) {
      out.set(eid, { state: 'unknown', note: '推断候选：未做形态核对，等测试/人工确认' });
      continue;
    }
    if (!kind || !site) {
      out.set(eid, { state: 'unknown', note: '缺 kind/site' });
      continue;
    }
    // 声明（P6）是 AI 的**意图**，不是从代码里抽出来的事实——拿代码形态去核它没有意义，
    // 否则每条声明都会显示"形态已消失"，把真警报淹掉
    if (basis === 'declared') {
      out.set(eid, { state: 'unknown', note: '声明（意图）：不做代码形态核对，用 constraint_verify 对照抽取' });
      continue;
    }
    const [relPath] = site.split(':');
    // 约束元素自己带 project_id；没有就用它指向的符号的
    let root = projectRootOf(db, eid);
    if (!root) {
      const symEid = Number(field(db, eid, 'symbol_eid') || 0);
      if (symEid) root = projectRootOf(db, symEid);
    }
    if (!root || !relPath) {
      out.set(eid, { state: 'unknown', note: '找不到项目根' });
      continue;
    }
    const lines = readLinesCached(path.join(root, relPath));
    if (!lines) {
      out.set(eid, { state: 'unknown', note: '文件读不到' });
      continue;
    }

    if (kind === 'POLICY') {
      // 注释原文：只比前 12 个字（避免标点/空白差异），够判"这条理由还在不在"
      const body = statement.replace(/^[^：]*：/, '').replace(/[*`]/g, '').trim();
      const probe = body.slice(0, 12);
      if (!probe) {
        out.set(eid, { state: 'unknown', note: '无原文' });
        continue;
      }
      // 比对时剥掉 markdown 装饰（**粗体**/`code`）——注释里带这些很常见，直接 includes 会误报"已消失"
      const at = lines.findIndex((l) => l.replace(/[*`]/g, '').includes(probe));
      out.set(eid, at >= 0 ? { state: 'ok' } : { state: 'stale', note: `文件里已找不到「${probe}」` });
      continue;
    }

    // 代码形态：优先在该符号当前的行范围内找；没有符号范围就退化成全文
    const symEid = Number(field(db, eid, 'symbol_eid') || 0);
    const loc = symEid
      ? (db.prepare('SELECT start_line, end_line FROM code_locations WHERE eid = ? LIMIT 1').get(symEid) as
          | { start_line: number; end_line: number }
          | undefined)
      : undefined;
    const rx = SHAPE_RX[kind] ?? /./;
    const from = loc ? Math.max(0, loc.start_line - 1) : 0;
    const to = loc ? Math.min(lines.length, loc.end_line) : lines.length;
    // 优先核对**约束自己的落点行**；落点行不在了才退回范围内找（多落点符号否则会拿错行）
    const siteLineNo = Number(site.split(':')[1]) || 0;
    const siteLine = siteLineNo > 0 ? lines[siteLineNo - 1] : undefined;
    const inRange = (l: string | undefined): boolean => !!l && !COMMENT_LINE.test(l) && rx.test(l);
    const hitLine = inRange(siteLine) ? siteLine : lines.slice(from, to).filter((l) => !COMMENT_LINE.test(l)).find((l) => rx.test(l));
    const probe = field(db, eid, 'probe').replace(/\s+/g, ' ').trim();
    const range = loc ? `${loc.start_line}-${loc.end_line}` : '全文';
    if (!hitLine) {
      out.set(eid, { state: 'stale', note: `该符号当前范围（${range}）内已看不到对应形态` });
      continue;
    }
    // 注释类约束：除形态外还要看"理由原文"还在不在（原文被删＝规则失去依据）；比对时忽略 markdown 装饰
    const norm = (s: string): string => s.replace(/\s+/g, ' ').replace(/[*`]/g, '').trim();
    if (basis === 'comment' && probe) {
      const still = lines.some((l) => norm(l).includes(norm(probe).slice(0, 12)));
      if (!still) {
        out.set(eid, { state: 'stale', note: `注释原文已不在（找「${probe.slice(0, 12)}…」）` });
        continue;
      }
    }
    // 代码类约束：落点行原文变了＝实现被改（不是消失）——"改了这个点"的常态，陈述即可
    if (basis === 'code' && probe && norm(hitLine) !== norm(probe)) {
      out.set(eid, { state: 'changed', note: '落点实现已变（形态还在）' });
      continue;
    }
    out.set(eid, { state: 'ok' });
  }
  return out;
}
