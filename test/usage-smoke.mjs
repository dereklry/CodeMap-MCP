/** C6 会话采集冒烟：多帧 zstd → 工具调用/结果/编辑；只写临时项目，不碰 .dsh。 */
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import zlib from 'node:zlib';
import { openDb } from '../dist/store/db.js';
import { collectUsage, parseConstraints, parseSession, renderUsageReport, reportUsage, writeUsageLedger } from '../dist/core/session-usage.js';

const zstd = zlib.zstdCompressSync;
const root = mkdtempSync(join(tmpdir(), 'codemap-usage-'));
const sessions = join(root, 'sessions');
const project = join(root, 'proj');
let passed = 0;
const ok = (cond, msg) => {
  assert.ok(cond, msg);
  passed++;
};

const lines = [
  JSON.stringify({ type: 'session', id: 's1', cwd: 'D:/x', createdAt: 1, origin: 'user', agentPreset: 'cordis' }),
  JSON.stringify({
    type: 'assistant/message',
    time: 2,
    data: { message: { content: [{ type: 'tool-call', id: 'c1', name: 'mcp__codemap__element_get', arguments: '{"eid":2280}' }] } },
  }),
  JSON.stringify({
    type: 'tool/result',
    time: 3,
    data: { message: { toolCallId: 'c1', content: [{ type: 'text', text: '事故约束(1)：⚠ L1 FRAME E-6633 同一 E-号只能一个 DOM 节点' }], isError: false } },
  }),
  JSON.stringify({
    type: 'assistant/message',
    time: 4,
    data: { message: { content: [{ type: 'tool-call', id: 'c2', name: 'edit', arguments: '{"file_path":"D:/x/proj/web2d/index.html","old_string":"a","new_string":"b"}' }] } },
  }),
];

try {
  const dir = join(sessions, '--x--', 's1');
  mkdirSync(dir, { recursive: true });
  const buf = Buffer.concat(lines.map((l) => zstd(Buffer.from(l + '\n'))));
  writeFileSync(join(dir, 'session.v4.jsonl.zstd'), buf);

  const recs = collectUsage(sessions, { cwdPrefix: 'D:/x', days: 30, projectRoot: 'D:/x/proj' });
  ok(recs.filter((r) => r.kind === 'session').length === 1, '1 session');
  ok(recs.filter((r) => r.kind === 'call').length === 1, '1 codemap call');
  ok(recs.filter((r) => r.kind === 'edit').length === 1, '1 edit');
  const call = recs.find((r) => r.kind === 'call');
  ok(call.constraints.some((x) => x.eid === 6633 && x.tier === 'L1'), 'L1 E-6633 parsed');
  const edit = recs.find((r) => r.kind === 'edit');
  ok(edit.file === 'web2d/index.html', 'file relativized');
  ok(parseSession(lines.join('\n')).length === 3, 'parseSession 3 records');
  const sym = parseConstraints('E-2280 code_symbol freezeLayout');
  ok(sym.length === 0, 'symbol line not a constraint');

  writeUsageLedger(project, recs);
  const db = openDb(project);
  try {
    const report = reportUsage(db, project);
    ok(report.calls === 1 && report.edits === 1, 'report counts');
    ok(report.investigationCalls === 1, 'investigation call counted');
    ok(report.sessionsWithCodeMap === 1, 'session used codemap');
    ok(report.categories.unneeded === 1, 'empty DB edit classified unneeded');
    ok(report.decisions[0]?.category === 'unneeded', 'decision category');
    ok(renderUsageReport(report).includes('编辑判定'), 'render has edit judgement');
  } finally {
    db.close();
  }
  console.log(`✔ usage smoke: ${passed} assertions`);
} finally {
  rmSync(root, { recursive: true, force: true });
}
