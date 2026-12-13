// 断言 E-9481 · M04(preflight.ts:254)：先判 lines 读得到才解析纳管状态——读不到判 unreadable，
// 不谎报"已纳管"。判据：目标文件在盘上不存在时，delivery.state 必须是 unreadable（不是 ok/none）。
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { preflightData } from '../../dist/core/preflight.js';
import { tmpLib, runAssert } from './_h.mjs';

const probe = () => {
  const lib = tmpLib();
  const dir = mkdtempSync(join(tmpdir(), 'codemap-assert-unreadable-'));
  try {
    lib.db.prepare('INSERT INTO projects (name, root, created_at) VALUES (?, ?, ?)').run('fixture-pf', dir, new Date().toISOString());
    const r = lib.svc.upsert({ authorKind: 'agent', type: 'code_symbol', name: 'ghost', ref: 'fixture-pf:symbol:ghost', fields: { file: { value: 'ghost.ts' }, line: { value: 1 } } });
    const eid = r.data.eid;
    lib.db.prepare('UPDATE elements SET project_id = (SELECT id FROM projects WHERE name = ?) WHERE eid = ?').run('fixture-pf', eid);
    lib.db.prepare('INSERT INTO code_locations (eid, path, start_line, end_line) VALUES (?, ?, ?, ?)').run(eid, 'ghost.ts', 1, 5);
    const d = preflightData(lib.db, { eid });
    return { state: d.delivery.state, focus: !!d.focus };
  } finally {
    lib.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
};

runAssert(
  'E-9481 读不到判 unreadable',
  () => {
    const r = probe();
    return [r.focus === true, r.state === 'unreadable'];
  },
  () => {
    // 违例样本：读不到却当成"没人纳管"（none）
    const r = { state: 'none', focus: true };
    return [r.focus === true, r.state === 'unreadable'];
  },
);
