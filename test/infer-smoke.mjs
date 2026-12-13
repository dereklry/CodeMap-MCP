/**
 * S2 冒烟：修复 diff → 候选约束 → 覆盖判定 → 可选保存 → 整体修复验证。
 * 纯 diff 用夹具字符串；DB 用临时库；verify 用一个最小 git 仓库（父提交失败/当前通过）。
 */
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { openDb } from '../dist/store/db.js';
import { ElementService } from '../dist/core/elements.js';
import { extractProject } from '../dist/code/extract.js';
import { recordBugfix } from '../dist/core/bugfix.js';
import { inferConstraints, inferFromDiff, minimizeCandidates, saveInferCandidates, verifyWholeFix } from '../dist/core/infer.js';
import { constraintsData } from '../dist/core/constraints.js';
import { stateData } from '../dist/core/overview.js';

const here = dirname(fileURLToPath(import.meta.url));
const fixture = join(here, 'fixture-constraint');
const dir = mkdtempSync(join(tmpdir(), 'codemap-infer-'));
const src = join(dir, 'src');
cpSync(fixture, src, { recursive: true });
const db = openDb(dir);
const svc = new ElementService(db);
let passed = 0;
/**
 * Windows 专属坑（2026-10-26 实测）：`git init` 出来的临时仓库刚用完就被 `rmSync` 删，
 * 十有八九 EPERM（git 自己的句柄/索引锁还没放，杀软顺手打开）。以前这三处裸删，
 * **断言全过也会把整套判红**，把"清理没做成"误报成"功能坏"。
 * 改成容错清理：删不掉就留一行提示，不判失败（真要清干净交给下次开机/Temp 回收）。
 */
const drop = (p) => {
  try {
    rmSync(p, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch (e) {
    process.stderr.write(`· 清理跳过（不影响结论）：${String(e?.code ?? e)} ${p}\n`);
  }
};
const ok = (c, m) => {
  assert.ok(c, m);
  passed++;
};

const ghostDiff = `diff --git a/web2d/index.html b/web2d/index.html
--- a/web2d/index.html
+++ b/web2d/index.html
@@ -850,4 +850,7 @@ function freezeLayout(saved){
-  free.innerHTML = '';
-  const cards = [...document.querySelectorAll('.card')];
+  const bandsCards = [...bands.querySelectorAll('.card')];
+  if (!bandsCards.length){ requestAnimationFrame(drawEdges); return; }
+  free.innerHTML = '';
+  const items = bandsCards.map((el) => el);
`;
const anchorDiff = `diff --git a/web2d/index.html b/web2d/index.html
--- a/web2d/index.html
+++ b/web2d/index.html
@@ -48,2 +48,4 @@
-  #handles .anchor-dot{pointer-events:auto}
+  #handles .anchor-dot{pointer-events:none}
+  body.anchor-mode #handles .anchor-dot{pointer-events:auto}
@@ -540,2 +542,3 @@
-  if (!dot) return;
-  if (!MOVE_MODE) return;
+  if (!dot || !MOVE_ANCHOR) return;
+  if (!MOVE_MODE || MOVE_ANCHOR) return;
`;

try {
  // 1) 纯 diff：残影 → FRAME；锚点 → PRIORITY + STATE + GUARD
  const g = inferFromDiff(ghostDiff);
  ok(g.candidates.some((c) => c.kind === 'FRAME' && c.statement.includes('DOM 节点')), '残影 diff → FRAME');
  ok(g.candidates[0]?.evidence.length >= 3, '残影候选带 3 条以上证据');
  const a = inferFromDiff(anchorDiff);
  ok(a.candidates.some((c) => c.kind === 'PRIORITY'), '锚点 diff → PRIORITY');
  ok(a.candidates.some((c) => c.kind === 'STATE' && c.statement.includes('互斥')), '锚点 diff → STATE 互斥');
  ok(a.candidates.some((c) => c.kind === 'GUARD' && c.statement.includes('锚点拖动')), '锚点 diff → GUARD');
  ok(a.candidates.every((c) => c.file === 'web2d/index.html'), '候选落点文件正确');

  // 2) DB：L1 → infer，覆盖判定 + needs-browser
  const now = new Date().toISOString();
  const scope = db
    .prepare('INSERT INTO scopes (name, roots, created_at, updated_at) VALUES (?, ?, ?, ?)')
    .run('fixture-infer', JSON.stringify([src]), now, now);
  db.prepare("INSERT INTO projects (scope_id, name, root, created_at) VALUES (?, 'fixture-infer', ?, ?)").run(
    Number(scope.lastInsertRowid),
    src,
    now,
  );
  extractProject(svc, db, 'fixture-infer', src, {});
  const sym = svc.get('fixture-infer:symbol:sort.ts#pickTop').data;
  ok(!!sym?.eid, '夹具符号已抽取');

  const bf = recordBugfix(svc, db, {
    symptom: '拖动后残影',
    statement: '同一 E-号只能有一个 DOM 节点；只从当前层取卡；append 前清旧层；目标层为空早退',
    kind: 'FRAME',
    repro: '?probe=8',
    sites: [sym.eid],
  });
  ok(bf.ok, `L1 建卡成功（${bf.ok ? '' : bf.reason}: ${bf.ok ? '' : bf.hint}）`);
  const inf = inferConstraints(db, svc, bf.data.eid, { diffText: ghostDiff });
  ok(inf.ok, 'infer 成功');
  ok(inf.data.candidates.length >= 1 && inf.data.candidates[0].kind === 'FRAME', 'infer 回 FRAME');
  ok(inf.data.candidates[0].verification === 'needs-browser', 'repro=浏览器探针 → needs-browser');
  ok(inf.data.covered >= 1, '与现有 L1 判定已覆盖');
  ok(inf.data.candidates[0].coveredBy === bf.data.eid, '覆盖指向 L1 E 号');

  // 3) 保存：只存未覆盖候选（换一条完全不同的 L1，让候选不被覆盖）
  const bf2 = recordBugfix(svc, db, {
    symptom: '另一条事故',
    statement: '只改颜色，不碰布局',
    kind: 'POLICY',
    repro: 'node test/check.mjs',
    sites: [svc.get('fixture-infer:symbol:sort.ts#bump').data.eid],
  });
  const inf2 = inferConstraints(db, svc, bf2.data.eid, { diffText: ghostDiff });
  ok(inf2.ok && inf2.data.covered === 0, '不同 L1 不覆盖候选');
  const saved = saveInferCandidates(svc, db, inf2.data);
  ok(saved.saved === 1 && saved.eids.length === 1, `保存 1 条候选（得到 ${saved.saved}）`);
  const row = db
    .prepare(
      `SELECT e.ref,
              (SELECT json_extract(value,'$') FROM element_fields WHERE eid=e.eid AND key='tier') tier,
              (SELECT json_extract(value,'$') FROM element_fields WHERE eid=e.eid AND key='basis') basis,
              (SELECT json_extract(value,'$') FROM element_fields WHERE eid=e.eid AND key='verification') verification
       FROM elements e WHERE e.eid=?`,
    )
    .get(saved.eids[0]);
  ok(row?.ref.includes(':infer:') && row.tier === 'auto' && row.basis === 'infer' && row.verification === 'candidate', '保存为 L2 推断候选');
  const l1List = constraintsData(db, { query: '残影', tier: 'bugfix' });
  ok(l1List.mode === 'code' && l1List.tier === 'bugfix' && l1List.items.some((x) => x.eid === bf.data.eid), 'constraints tier=bugfix 查到事故');
  const infList = constraintsData(db, { tier: 'infer' });
  ok(infList.mode === 'code' && infList.items.some((x) => x.eid === saved.eids[0]), 'constraints tier=infer 查到推断');
  const srch = svc.search('残影', { type: 'constraint', tier: 'bugfix' });
  ok(srch.ok && srch.data.some((x) => x.eid === bf.data.eid), 'element_search tier=bugfix 过滤');
  const st = stateData(db, 'fixture-infer', 0);
  ok(st.constraints.l1 >= 1 && st.recentAccidents.some((a) => a.eid === bf.data.eid), 'project_state 约束计数+最近事故');
  extractProject(svc, db, 'fixture-infer', src, { force: true });
  const afterExtract = db.prepare('SELECT state FROM elements WHERE eid=?').get(saved.eids[0]);
  ok(afterExtract && afterExtract.state !== 'missing', `重抽后推断候选未 missing（得到 ${afterExtract?.state}）`);

  // 4) 整体修复验证：最小 git 仓库（父提交 check 失败 / 当前通过）
  const repo = mkdtempSync(join(tmpdir(), 'codemap-infer-git-'));
  try {
    const git = (...a) => {
      const r = spawnSync('git', ['-C', repo, ...a], { encoding: 'utf8' });
      assert.equal(r.status, 0, `git ${a.join(' ')}：${r.stderr}`);
      return (r.stdout ?? '').trim();
    };
    git('init', '-q');
    git('config', 'user.email', 'smoke@example.com');
    git('config', 'user.name', 'smoke');
    writeFileSync(join(repo, 'check.mjs'), "process.exit(1);\n");
    git('add', '.');
    git('commit', '-qm', 'bug');
    writeFileSync(join(repo, 'check.mjs'), "process.exit(0);\n");
    git('add', '.');
    git('commit', '-qm', 'fix');
    const fix = git('rev-parse', 'HEAD');
    const report = {
      bugfix: { eid: 1, name: 'x', ref: 'p:constraint:bugfix:x', symptom: 'x', statement: 'x', commit: fix, repro: 'node check.mjs', test: '', projectRoot: repo },
      files: ['check.mjs'],
      candidates: [],
      covered: 0,
      notes: [],
    };
    const v = verifyWholeFix(report);
    ok(v.verdict === 'repro-verified', `整体修复验证 repro-verified（得到 ${v.verdict}）`);

    // 5) 候选级最小集：B/C 必要、D 冗余（同一 worktree 内逐条移除 added 行）
    const repo2 = mkdtempSync(join(tmpdir(), 'codemap-min-git-'));
    try {
      const g2 = (...a) => {
        const r = spawnSync('git', ['-C', repo2, ...a], { encoding: 'utf8' });
        assert.equal(r.status, 0, `git2 ${a.join(' ')}：${r.stderr}`);
        return (r.stdout ?? '').trim();
      };
      g2('init', '-q');
      g2('config', 'user.email', 'smoke@example.com');
      g2('config', 'user.name', 'smoke');
      writeFileSync(join(repo2, 'check.mjs'), "import fs from 'node:fs';process.exit(fs.readFileSync('data.txt','utf8').includes('B')&&fs.readFileSync('data.txt','utf8').includes('C')?0:1);\n");
      writeFileSync(join(repo2, 'data.txt'), 'A\nD\n');
      g2('add', '.');
      g2('commit', '-qm', 'bug');
      writeFileSync(join(repo2, 'data.txt'), 'A\nB\nC\nD\n');
      g2('add', '.');
      g2('commit', '-qm', 'fix');
      const fix2 = g2('rev-parse', 'HEAD');
      const mk = (line, text, idx) => ({ kind: 'FRAME', statement: `c${idx}`, file: 'data.txt', line, site: `data.txt:${line}`, evidence: [`+ ${text}`], score: 1, verification: 'command', addedLines: [{ type: '+', file: 'data.txt', line, text }] });
      const minRep = {
        bugfix: { eid: 1, name: 'x', ref: 'p:constraint:bugfix:x', symptom: 'x', statement: 'x', commit: fix2, repro: 'node check.mjs', test: '', projectRoot: repo2 },
        files: ['data.txt'],
        candidates: [mk(2, 'B', 1), mk(3, 'C', 2), mk(4, 'D', 3)],
        covered: 0,
        notes: [],
      };
      const min = minimizeCandidates(minRep);
      ok(min.verdict === 'minimal-set', `候选级最小集 verdict（得到 ${min.verdict}: ${min.note}）`);
      ok(JSON.stringify(min.essential) === '[0,1]', `B/C 必要（得到 ${JSON.stringify(min.essential)}）`);
      ok(JSON.stringify(min.redundant) === '[2]', `D 冗余（得到 ${JSON.stringify(min.redundant)}）`);
    } finally {
      drop(repo2);
    }
  } finally {
    drop(repo);
  }

  console.log(`infer-smoke: ${passed} 项通过`);
} finally {
  db.close?.();
  drop(dir);
}
