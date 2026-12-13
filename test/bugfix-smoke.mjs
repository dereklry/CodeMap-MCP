/**
 * L1 事故约束冒烟（2026-10-24）：
 *   真实 bug 修复 → tier=bugfix → code_map/element_get 先出；自动建议保持 L2；重抽不丢。
 */
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from '../dist/store/db.js';
import { ElementService } from '../dist/core/elements.js';
import { extractProject } from '../dist/code/extract.js';
import { checkConstraints } from '../dist/core/constraint-status.js';
import { verifyDeclared } from '../dist/core/declared.js';
import { bugfixHintsFor, listBugfixes, recordBugfix } from '../dist/core/bugfix.js';
import { renderCard, renderImpact, renderWhere } from '../dist/mcp/render.js';import { codeMapData } from '../dist/core/where.js';

const here = dirname(fileURLToPath(import.meta.url));
const fixture = join(here, 'fixture-constraint');
const dir = mkdtempSync(join(tmpdir(), 'codemap-bugfix-'));
const src = join(dir, 'src');
cpSync(fixture, src, { recursive: true });
const db = openDb(dir);
const svc = new ElementService(db);
let passed = 0;
const ok = (c, m) => {
  assert.ok(c, m);
  passed++;
};

const fieldOf = (eid, key) => {
  const r = db.prepare('SELECT value FROM element_fields WHERE eid=? AND key=?').get(eid, key);
  if (!r) return null;
  try {
    return JSON.parse(r.value);
  } catch {
    return r.value;
  }
};

try {
  const now = new Date().toISOString();
  const scope = db
    .prepare('INSERT INTO scopes (name, roots, created_at, updated_at) VALUES (?, ?, ?, ?)')
    .run('fixture-bugfix', JSON.stringify([src]), now, now);
  db.prepare("INSERT INTO projects (scope_id, name, root, created_at) VALUES (?, 'fixture-bugfix', ?, ?)").run(
    Number(scope.lastInsertRowid),
    src,
    now,
  );

  extractProject(svc, db, 'fixture-bugfix', src, {});
  const sym = svc.get('fixture-bugfix:symbol:sort.ts#pickTop').data;
  ok(!!sym?.eid, '夹具符号 pickTop 已抽取');

  // 1) 记录 L1：必须带证据；字段/边/幂等
  const noEvidence = recordBugfix(svc, db, {
    symptom: '拖动后留一张卡',
    statement: '同一元素只能有一个 DOM 节点',
    sites: [sym.eid],
  });
  ok(!noEvidence.ok && noEvidence.reason === 'evidence_required', '无证据拒绝 L1');

  const rec = recordBugfix(svc, db, {
    symptom: '拖动后旧位置留一张卡（残影）',
    statement: '同一 E-号在画布上只能有一个 DOM 节点；append 前清旧层',
    attention: '改这里时：只从新层取卡；append 前清空旧层；旧层为空要早退',
    kind: 'FRAME',
    commit: '4347ebf',
    repro: '?probe=8',
    sites: [sym.eid],
  });
  ok(rec.ok, `L1 记录成功（${rec.ok ? '' : rec.reason}）`);
  const bid = rec.data.eid;
  ok(rec.data.tier === 'bugfix', 'tier=bugfix');
  ok(rec.data.created, '首次记录 created');
  ok(fieldOf(bid, 'tier') === 'bugfix', '字段 tier=bugfix');
  ok(fieldOf(bid, 'basis') === 'bugfix', '字段 basis=bugfix');
  ok(fieldOf(bid, 'symptom').includes('残影'), '症状入库');
  ok(fieldOf(bid, 'attention').includes('清空旧层'), '注意范围入库');
  ok(fieldOf(bid, 'commit') === '4347ebf', 'commit 入库');
  const edge = db.prepare("SELECT 1 FROM relations WHERE src=? AND dst=? AND kind='references'").get(bid, sym.eid);
  ok(!!edge, 'references 边已连到符号');

  const again = recordBugfix(svc, db, {
    symptom: '拖动后旧位置留一张卡（残影）',
    statement: '同一 E-号在画布上只能有一个 DOM 节点；append 前清旧层',
    attention: '改这里时：只从新层取卡；append 前清空旧层；旧层为空要早退',
    kind: 'FRAME',
    commit: '4347ebf',
    repro: '?probe=8',
    sites: [sym.eid],
  });
  ok(again.ok && again.data.eid === bid && !again.data.created, '重复记录幂等，回同一 E 号');

  // 2) 卡片：L1 优先，自动建议在后
  const card = svc.get(sym.eid).data;
  ok(card.constraints[0]?.tier === 'bugfix', `卡片第一条是 L1（得到 ${card.constraints[0]?.tier}）`);
  const text = renderCard(card, 4000);
  ok(text.indexOf('事故约束') >= 0 && text.indexOf('事故约束') < text.indexOf('自动建议'), '渲染：事故约束在自动建议之前');
  ok(text.includes('4347ebf') && text.includes('残影'), '渲染：带 commit 与症状');

  const impactText = renderImpact(
    {
      root: { eid: 1, name: 'root', type: 'code_symbol', file: 'a.ts', line: 1 },
      depth: 1,
      strict: false,
      nodes: [],
      edges: [],
      files: [],
      tests: [],
      truncated: false,
      constraints: [
        {
          eid: bid,
          kind: 'PRIORITY',
          statement: '锚点默认不接管点击',
          site: 'a.ts:1',
          tier: 'bugfix',
          symptom: '选中困难',
          commit: '81596ed',
          state: 'unknown',
          on: 'bindDrag',
          onDepth: 1,
        },
      ],
    },
    2000,
  );
  ok(impactText.includes('锚点默认不接管点击') && impactText.includes('81596ed'), 'impact L1 不吞 statement');

  // 3) 现行状态：L1 不做形态核对（unknown，不误报 stale）
  const chk = checkConstraints(db, [bid]).get(bid);
  ok(chk?.state === 'unknown' && /事故/.test(chk?.note ?? ''), `L1 状态 unknown/事故（得到 ${chk?.state}）`);

  // 4) 声明核验：L1 不应混进 undeclared
  const rep = verifyDeclared(db, sym.eid);
  ok(!rep.undeclared.some((u) => u.eid === bid), 'verifyDeclared 不把 L1 当 undeclared');

  // 5) code_map：L1 直接怼在候选上；L2 不入
  const hints = bugfixHintsFor(db, [sym.eid]).get(sym.eid) ?? [];
  ok(hints.some((h) => h.eid === bid && h.commit === '4347ebf'), 'bugfixHintsFor 回 L1');
  const where = codeMapData(db, 'pickTop', { project: 'fixture-bugfix' });
  ok(where.candidates[0]?.bugfix?.some((b) => b.eid === bid), 'code_map 候选带 L1');
  const whereText = renderWhere(where, 2000);
  ok(whereText.includes('L1 事故 1'), 'code_map 渲染 L1');
  ok(!whereText.includes('自动建议'), 'code_map 不渲染 L2');
  ok(listBugfixes(db, 'fixture-bugfix').some((b) => b.eid === bid), 'bugfix list 能列出');

  // 6) 全量重抽不丢：L1 跳过 missing；字段保留
  extractProject(svc, db, 'fixture-bugfix', src, { force: true });
  const after = db.prepare('SELECT state FROM elements WHERE eid=?').get(bid);
  ok(after && after.state !== 'missing', `重抽后 L1 未 missing（得到 ${after?.state}）`);
  ok(fieldOf(bid, 'tier') === 'bugfix', '重抽后 tier 仍 bugfix');
  ok(fieldOf(bid, 'statement').includes('DOM 节点'), '重抽后 statement 保留');

  // 7) 旧 auto 仍是 L2（夹具里 pickTop 的 ORDER/BOUND 由抽取落成）
  const autos = card.constraints.filter((c) => c.tier !== 'bugfix');
  ok(autos.length > 0 && autos.every((c) => c.tier === 'auto'), '自动建议保持 L2');

  console.log(`bugfix-smoke: ${passed} 项通过`);
} finally {
  db.close?.();
  rmSync(dir, { recursive: true, force: true });
}
