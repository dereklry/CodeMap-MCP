// 断言 E-9519 · M04(shell.ts:371)：登记表读不出来 → 如实报 error，绝不当成"没人纳管"。
// 判据：坏 JSON 的登记表旁边放一个文件，shellStatusFor 必须 error 非空且 mounted=false。
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { shellStatusFor, SHELL_REGISTRY_FILE } from '../../dist/core/shell.js';
import { runAssert } from './_h.mjs';

const probe = () => {
  const dir = mkdtempSync(join(tmpdir(), 'codemap-assert-reg-'));
  try {
    writeFileSync(join(dir, 'a.ts'), 'export const a = 1;\n', 'utf8');
    writeFileSync(join(dir, SHELL_REGISTRY_FILE), '{ this is not json', 'utf8');
    const st = shellStatusFor(join(dir, 'a.ts'));
    return { mounted: st.mounted, hasError: !!st.error, error: st.error ?? '' };
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
};

runAssert(
  'E-9519 坏登记表如实报错',
  () => {
    const r = probe();
    return [r.mounted === false, r.hasError === true, /JSON|登记表/.test(r.error)];
  },
  () => {
    // 违例样本：读坏了却当成"没人纳管"（error 空）
    const r = { mounted: false, hasError: false, error: '' };
    return [r.mounted === false, r.hasError === true, /JSON|登记表/.test(r.error)];
  },
);
