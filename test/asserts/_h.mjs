/** 断言共用小工具（runner 对目录里 `*.mjs` 全跑；`_` 前缀的不是断言）。纯 ESM，不许 require */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../../dist/store/db.js';
import { ElementService } from '../../dist/core/elements.js';

/** 一次性临时平台库（幂等类断言用，绝不碰生产库） */
export function tmpLib() {
  const dir = mkdtempSync(join(tmpdir(), 'codemap-assert-'));
  const db = openDb(dir);
  const svc = new ElementService(db);
  return {
    db,
    svc,
    close() {
      db.close?.();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}


export function finish(name, results) {
  const failed = results.filter((r) => !r.pass);
  const n = results.length;
  if (failed.length) {
    console.error(`✘ ${name} · ${n} 条断言 · 失败 ${failed.length}：${failed.map((f) => f.what).join(' | ')}`);
    process.exitCode = 1;
    return;
  }
  console.log(`✔ ${name} · ${n} 条断言全过`);
}

/**
 * 断言的统一形态：
 *   默认模式 → checker() 跑**生产行为**，必须全绿；
 *   --selftest → broken() 用违例样本喂同一个 checker，必须至少一条红（否则＝空转断言，判失败）。
 */
export function runAssert(name, checker, broken) {
  if (!process.argv.includes('--selftest')) {
    const good = checker();
    finish(name, good.map((p, i) => ({ what: `c${i}`, pass: p })));
    return;
  }
  const bad = broken();
  const detected = bad.includes(false);
  console.log(detected ? `✔ ${name} · selftest 已红（非空转）· ${bad.length} 条` : `✘ ${name} · selftest 没能变红＝空转断言！`);
  if (!detected) process.exitCode = 1;
}
