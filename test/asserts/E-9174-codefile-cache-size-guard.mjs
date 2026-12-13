// 断言 E-9174 · M08(code-file.ts:26)：缓存 guard 字段必须与写入字段同集合（mtime+size）——
// 只比 mtime（或只比 size）会假命中。判据：**等长之外的改写必须被看见**（长度变了就一定重读）。
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readLinesCached } from '../../dist/core/code-file.js';
import { runAssert } from './_h.mjs';

const body = (n) => Array.from({ length: n }, (_, i) => `line ${i}`).join('\n');

const probe = () => {
  const dir = mkdtempSync(join(tmpdir(), 'codemap-assert-cache-'));
  const f = join(dir, 'a.ts');
  try {
    writeFileSync(f, body(3), 'utf8');
    const first = readLinesCached(f)?.length ?? -1;
    writeFileSync(f, body(9), 'utf8'); // 长度变了：缓存必须失效
    const second = readLinesCached(f)?.length ?? -1;
    return { first, second };
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
};

runAssert(
  'E-9174 缓存 size guard 生效',
  () => {
    const r = probe();
    return [r.first === 3, r.second === 9];
  },
  () => {
    // 违例样本：只按 mtime 判缓存（长度变了也命中旧值）⇒ 读出 3 行
    const brokenRead = () => ({ first: 3, second: 3 });
    const r = brokenRead();
    return [r.first === 3, r.second === 9];
  },
);
