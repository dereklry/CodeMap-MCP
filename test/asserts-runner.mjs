/**
 * 断言 runner（v3-b）：跑 test/asserts/E-*.mjs 两遍——
 *   默认模式：生产行为必须绿；
 *   --selftest：违例样本必须让同一个检查变红（非空转证明）。
 * 全绿后把 `assertion`/`assert_verified` 登记回生产库的约束元素（字段走正常写面：ai_draft、幂等）。
 *
 * 设计：docs/设计-约束闭环v3-框架申报与断言闸.md §4/§5·C3。
 * 用法：node dist/cli.js verify --suite asserts（`all` 不含本套件——它会写生产库字段）
 */
import { readdirSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from '../dist/store/db.js';
import { ElementService } from '../dist/core/elements.js';

const here = dirname(fileURLToPath(import.meta.url));
const dir = join(here, 'asserts');
const node = process.execPath;
const files = readdirSync(dir)
  .filter((f) => /^E-\d+-.*\.mjs$/.test(f))
  .sort();

if (!files.length) {
  console.error('✘ asserts：目录里没有 E-*.mjs');
  process.exitCode = 1;
}

const results = [];
for (const f of files) {
  const p = join(dir, f);
  const run = (flag) =>
    spawnSync(node, ['--disable-warning=ExperimentalWarning', p, ...(flag ? [flag] : [])], {
      cwd: process.cwd(),
      encoding: 'utf8',
      timeout: 30000,
    });
  const good = run();
  const bad = run('--selftest');
  const okGood = good.status === 0;
  const okBad = bad.status === 0 && /selftest 已红/.test(bad.stdout || '');
  results.push({ file: f, okGood, okBad, out: (good.stdout || '').trim().split('\n').pop() || good.stderr?.slice(0, 120) });
  if (!okGood) console.error(`✘ ${f} 生产模式失败：${(good.stderr || good.stdout || '').slice(0, 200)}`);
  if (!okBad) console.error(`✘ ${f} selftest 无效（期望 exit0 + "selftest 已红"）：${(bad.stdout || '').slice(0, 200)}`);
}

const failed = results.filter((r) => !r.okGood || !r.okBad);
let recorded = 0;
if (!failed.length && existsSync(join(process.cwd(), '.codemap', 'plat.db'))) {
  const db = openDb(process.cwd());
  const svc = new ElementService(db);
  const iso = new Date().toISOString();
  for (const r of results) {
    const m = /^E-(\d+)-/.exec(r.file);
    if (!m) continue;
    const eid = Number(m[1]);
    const row = db.prepare('SELECT ref, type FROM elements WHERE eid = ? AND deleted_at IS NULL').get(eid);
    if (!row || row.type !== 'constraint') continue;
    const res = svc.upsert({
      type: 'constraint',
      ref: row.ref,
      authorKind: 'agent',
      fields: {
        assertion: { value: `test/asserts/${r.file}` },
        assert_verified: { value: `green@${iso} red-selftest@${iso}` },
      },
    });
    if (res.ok) recorded++;
  }
  db.close?.();
}

const n = results.length;
if (failed.length) {
  console.error(`✘ asserts · ${n} 条断言 · 失败 ${failed.length}（${failed.map((f) => f.file).join(', ')}）`);
  process.exitCode = 1;
} else {
  console.log(`✔ asserts · ${n} 条断言 · 每项"生产绿+selftest 红"双验 · 登记回库 ${recorded} 条（constraint.assertion/assert_verified）`);
}
