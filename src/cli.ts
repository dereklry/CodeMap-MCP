#!/usr/bin/env node
// codemap-shell v1 · models:auto · framework:161066a
/** CLI：init/status/demo/get/search/serve */

import path from 'node:path';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { appendEvent, dbPathFor, nowIso, openDb, runBatch } from './store/db.js';
import { ElementService } from './core/elements.js';
import { startMcpServer } from './mcp/server.js';
import { startUiServer } from './http/server.js';
import { listScopes, resolveProject, saveScope } from './code/scope.js';
import { extractProject } from './code/extract.js';
import { briefData } from './core/brief.js';
import { selfCheckData } from './core/selfcheck.js';
import { codeMapData, resolveRoots } from './core/where.js';
import { impactData } from './core/impact.js';
import { chainsOf, renderChains } from './core/chainview.js';
import { addProject, listProjects, mergeProjects, projectIdForRoot, projectTree, scanProject, setProjectParent } from './core/projects.js';
import { changeFeed } from './core/feed.js';
import { confirmPlan, createPlan, getChange, listChanges, renderPlan } from './core/logic.js';
import { detectAiIdentity, renderIdentity } from './core/ai-identity.js';
import { groupChange, renderGroups } from './core/logic-group.js';
import { auditChange, renderAudit } from './core/logic-audit.js';
import { checkSplit, renderSplit } from './core/logic-split.js';
import { archiveChange, renderArchive } from './core/logic-archive.js';
import { gapReport, renderGaps } from './core/logic-gaps.js';
import { adoptCommit } from './core/logic-retro.js';
import { gateStaged, installHook } from './core/logic-gate.js';
import { importLedgerPath, renderExport, renderImport, writeLedgerJson } from './core/logic-ledger-json.js';
import { diffUnits, gitDiff, renderScope, saveScopeReport, scopeReport, staleFiles } from './core/logic-diff.js';
import { diffSlots, renderSlotDiff, renderSlots, slotsFor } from './core/slots.js';
import { roadmapData } from './core/roadmap.js';
import { constraintsData, constraintSearchData } from './core/constraints.js';
import { preflightData } from './core/preflight.js';
import { INTENTS, type Intent } from './core/salience.js';
import { pulseData } from './core/pulse.js';
import { reconcileData } from './core/reconcile.js';
import { collectUsage, renderUsageReport, reportUsage, writeUsageLedger } from './core/session-usage.js';
import { capEvalData, renderCapEval } from './core/cap-eval.js';
import { listBugfixes, recordBugfix } from './core/bugfix.js';
import { gateCheck, renderGate, stagedFiles, supersedeConstraint } from './core/check.js';
import { restateDeclaredConstraint } from './core/declared.js';
import {
  shellChangedFiles,
  shellStatusFor,
  shellRegisteredFiles,
  registryPathNear,
  loadRegistryFile,
  shellCheckFile,
  shellImportFile,
  shellMountFile,
  shellUnmountFile,
  shellSyncFile,
  renderShellCheck,
  renderShellImport,
  shellWhy,
  renderShellWhy,
  shellWhyEid,
  renderShellWhyEid,
  stripAnnotations,
  renderStrip,
  stampFile,
  findAnnotationHotspots,
  findUnfilledDeclared,
  renderUnfilled,
  renderHotspots,
  renderStamp,
  findOrphanDeclared,
  applyOrphanFixes,
  renderOrphans,
  type OrphanFixResult,
  parseCtlAnnotations,
  SHELL_REGISTRY_FILE,
  SHELL_PROTOCOL_VERSION,
  type ImportResult,
} from './core/shell.js';
import { inferConstraints, minimizeCandidates, saveInferCandidates, verifyWholeFix } from './core/infer.js';
import { renderBrief, renderBugfixRecord, renderChangeFeed, renderConstraints, renderImpact, renderInfer, renderPulse, renderReconcile, renderRoadmap, renderSelfCheck, renderVerify, renderWhere, renderPreflight } from './mcp/render.js';

const ROOT = process.env.CODEMAP_PROJECT ? path.resolve(process.env.CODEMAP_PROJECT) : process.cwd();

function arg(name: string, fallback?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] ?? fallback : fallback;
}

/** 列表参数：`--touch a,b --touch c` 两种写法都收（逗号分隔或重复给）。 */
function argList(name: string): string[] {
  const out: string[] = [];
  process.argv.forEach((v, i) => {
    if (v !== `--${name}`) return;
    const next = process.argv[i + 1];
    if (!next || next.startsWith('--')) return;
    for (const part of next.split(',')) {
      const s = part.trim();
      if (s) out.push(s);
    }
  });
  return out;
}

async function main(): Promise<void> {
  const cmd = process.argv[2] ?? 'status';

  // ui：单独起只读服务（自己开库），不走 main 的 db 生命周期
  if (cmd === 'ui') {
    const port = Number(arg('port') ?? 43130);
    const handle = await startUiServer(ROOT, { port });
    process.stdout.write(`✔ 2D 首屏：${handle.url}\n   项目：${path.basename(ROOT)}（.codemap/plat.db）\n`);
    if (process.argv.includes('--open')) {
      spawn('cmd', ['/c', 'start', '', handle.url], { detached: true, stdio: 'ignore' }).unref();
    }
    await new Promise<void>((resolve) => {
      process.on('SIGINT', () => {
        handle.close();
        resolve();
      });
    });
    return;
  }

  const db = openDb(ROOT);
  const svc = new ElementService(db);
  try {
    switch (cmd) {
      case 'init': {
        process.stdout.write(`✔ 平台库就绪：${dbPathFor(ROOT)}\n`);
        return;
      }
      case 'status': {
        const byType = db
          .prepare('SELECT type, COUNT(*) c FROM elements WHERE deleted_at IS NULL GROUP BY type ORDER BY c DESC')
          .all() as Array<{ type: string; c: number }>;
        const byState = db
          .prepare('SELECT state, COUNT(*) c FROM element_fields GROUP BY state ORDER BY c DESC')
          .all() as Array<{ state: string; c: number }>;
        const ev = db.prepare('SELECT COUNT(*) c FROM events').get() as { c: number };
        process.stdout.write(
          JSON.stringify(
            { project: ROOT, db: dbPathFor(ROOT), elementsByType: byType, fieldsByState: byState, events: ev.c },
            null,
            2,
          ) + '\n',
        );
        return;
      }
      case 'get': {
        const key = process.argv[3];
        if (!key) throw new Error('用法：codemap get <E-号|ref>');
        const r = svc.get(/^\d+$/.test(key) ? Number(key) : key);
        process.stdout.write(JSON.stringify(r, null, 2) + '\n');
        return;
      }
      case 'search': {
        const q = process.argv[3] ?? '';
        const r = svc.search(q, { type: arg('type'), tier: arg('tier'), limit: 20 });
        process.stdout.write(JSON.stringify(r, null, 2) + '\n');
        return;
      }
      case 'demo': {
        demo(db, svc);
        return;
      }
      case 'scope': {
        const sub = process.argv[3] ?? 'list';
        if (sub === 'list') {
          process.stdout.write(JSON.stringify(listScopes(db), null, 2) + '\n');
          return;
        }
        if (sub === 'add') {
          const name = arg('name');
          const root = arg('root');
          if (!name || !root) throw new Error('用法：codemap scope add --name <scope名> --root <目录> [--project 名字=相对路径]...');
          const projects: Array<{ name: string; root: string }> = [];
          const argv = process.argv.slice(4);
          for (let i = 0; i < argv.length; i++) {
            if (argv[i] === '--project') {
              const v = argv[++i] ?? '';
              const [n, r] = v.split('=');
              if (n && r) projects.push({ name: n, root: r });
            }
          }
          const excludes = (arg('exclude') ?? '**/node_modules/**,**/dist/**,**/.git/**,**/.codemap/**,.tmp-probe/**')
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean);
          if (!projects.length) projects.push({ name: path.basename(root), root: '.' });
          saveScope(db, { name, roots: [path.resolve(root)], excludes, projects });
          process.stdout.write(`✔ scope ${name}：${projects.length} 个项目\n`);
          return;
        }
        throw new Error('用法：codemap scope list | codemap scope add --name X --root R ...');
      }
      case 'extract': {
        const got = resolveProject(db, { scope: arg('scope'), project: arg('project') });
        if (!got) throw new Error('找不到项目：检查 --scope/--project（先 codemap scope list）');
        const st = runBatch(db, 'extract', { project: got.name, root: got.root }, () =>
          extractProject(svc, db, got.name, got.root, {
            excludes: got.excludes,
            maxFiles: Number(arg('max-files') ?? 3000),
            force: process.argv.includes('--force'),
          }),
        );
        process.stdout.write(JSON.stringify({ project: got.name, root: got.root, ...st }, null, 2) + '\n');
        return;
      }
      case 'ego': {
        const eid = Number(String(process.argv[3] ?? '').replace(/^E-?/i, ''));
        if (!eid) throw new Error('用法：codemap ego E-3 [--hops 2]');
        const r = svc.ego(eid, Number(arg('hops') ?? 1));
        process.stdout.write(JSON.stringify(r, null, 2) + '\n');
        if (!r.ok) process.exitCode = 2;
        return;
      }
      case 'merge': {        const opts = parseMergeArgs(process.argv.slice(3));
        if (!opts.sources.length) throw new Error('用法：codemap merge E-3 E-4 [--name 新名字] [--type plugin] [--mode group|absorb] [--note 理由]');
        const r = svc.merge({
          sources: opts.sources,
          mode: opts.mode,
          name: opts.name,
          type: opts.type,
          note: opts.note,
          author: 'user',
        });
        process.stdout.write(JSON.stringify(r, null, 2) + '\n');
        if (!r.ok) process.exitCode = 2;
        return;
      }
      case 'ungroup': {
        const eid = Number(String(process.argv[3] ?? '').replace(/^E-?/i, ''));
        if (!eid) throw new Error('用法：codemap ungroup E-9');
        const r = svc.ungroup(eid);
        process.stdout.write(JSON.stringify(r, null, 2) + '\n');
        if (!r.ok) process.exitCode = 2;
        return;
      }
      case 'maintain': {
        const sub = process.argv[3] ?? 'noop';
        if (sub === 'noop') {
          const pending = db
            .prepare("SELECT COUNT(*) c FROM field_history WHERE note IS NULL AND before = after")
            .get() as { c: number };
          db.prepare("UPDATE field_history SET note = 'noop' WHERE note IS NULL AND before = after").run();
          const total = db.prepare("SELECT COUNT(*) c FROM field_history WHERE note = 'noop'").get() as { c: number };
          process.stdout.write(
            `✔ 同值历史已标注：本次 +${pending.c}，累计 ${total.c} 条 note='noop'（只加备注，不改 before/after/version）\n`,
          );
          return;
        }
        if (sub === 'refs') {
          // 2026-10-22：多项目前提——模块名/文件名会跨项目撞车（module:test），
          // 一次性把已有 ref 补上项目前缀；顺手删跨项目的 auto contains 边（D17：跨项目不自动连）。
          const rows = db
            .prepare(
              `SELECT e.eid, e.ref, p.name pname FROM elements e JOIN projects p ON p.id = e.project_id
               WHERE e.ref LIKE 'module:%' OR e.ref LIKE 'symbol:%'`,
            )
            .all() as Array<{ eid: number; ref: string; pname: string }>;
          let renamed = 0;
          for (const r of rows) {
            if (r.ref.startsWith(`${r.pname}:`)) continue;
            db.prepare('UPDATE elements SET ref = ? WHERE eid = ?').run(`${r.pname}:${r.ref}`, r.eid);
            renamed++;
          }
          const del = db
            .prepare(
              `DELETE FROM relations WHERE kind = 'contains' AND provenance = 'auto'
                 AND (SELECT project_id FROM elements WHERE eid = relations.src)
                  IS NOT (SELECT project_id FROM elements WHERE eid = relations.dst)`,
            )
            .run();
          process.stdout.write(`✔ refs：${renamed} 个元素加项目前缀；删跨项目 contains 边 ${del.changes} 条\n`);
          return;
        }
        throw new Error('用法：codemap maintain noop|refs');
      }
      case 'where': {
        const rest = process.argv.slice(3);
        const valueFlags = new Set(['--project', '--limit', '--budget']);
        const words: string[] = [];
        for (let i = 0; i < rest.length; i++) {
          const a = rest[i]!;
          if (a.startsWith('--')) {
            if (valueFlags.has(a)) i++; // 跳过这个 flag 的值
            continue;
          }
          words.push(a);
        }
        const q = words.join(' ');
        if (!q) throw new Error('用法：codemap where "任务词" [--project <项目名>] [--limit 5]');
        const budget = Number(arg('budget') ?? 900);
        process.stdout.write(renderWhere(codeMapData(db, q, { project: arg('project'), limit: Number(arg('limit') ?? 5) }), budget) + '\n');
        return;
      }
      /**
       * preflight：改前一张卡（P1′ 单入口）。位置参数解析照 `where` 的写法——
       * 值型 flag 必须连同它的值一起跳过，否则 `--budget 2200` 的 2200 会被当成正文词拼进 query（K511 踩过）。
       */
      case 'preflight': {
        const rest = process.argv.slice(3);
        const valueFlags = new Set(['--project', '--intent', '--limit', '--budget']);
        const words: string[] = [];
        for (let i = 0; i < rest.length; i++) {
          const a = rest[i]!;
          if (a.startsWith('--')) {
            if (valueFlags.has(a)) i++;
            continue;
          }
          words.push(a);
        }
        const q = words.join(' ');
        const num = /^(?:E-?)?(\d+)$/i.exec(q)?.[1];
        const asEid = num != null && words.length === 1 ? Number(num) : undefined;
        const rawIntent = arg('intent');
        const intentArg: Intent | undefined = (INTENTS as string[]).includes(rawIntent ?? '') ? (rawIntent as Intent) : undefined;
        if (rawIntent && !intentArg) {
          process.stderr.write(`⚠ intent="${rawIntent}" 不认（只支持 ${INTENTS.join('|')}），按不加权处理\n`);
        }
        if (!q) throw new Error('用法：codemap preflight "符号名|E-号|任务词" [--intent behavior|ui|data|rename|test] [--project <名>] [--optional] [--all] [--budget 2200]');
        const d = preflightData(db, {
          query: asEid == null ? q : undefined,
          eid: asEid,
          project: arg('project'),
          intent: intentArg,
        });
        process.stdout.write(
          renderPreflight(d, Number(arg('budget') ?? 2200), {
            optional: process.argv.includes('--optional'),
            all: process.argv.includes('--all'),
          }) + '\n',
        );
        return;
      }
      case 'constraint-search': {
        const q = process.argv.slice(3).filter((a) => !a.startsWith('--'))[0] ?? '';
        const d = constraintSearchData(db, { query: q, kind: arg('kind'), tier: (arg('tier') as 'all' | undefined) ?? 'all', limit: Number(arg('limit') ?? 8) });
        process.stdout.write(renderConstraints(d, Number(arg('budget') ?? 900)) + '\n');
        return;
      }
      case 'impact': {
        const eid = Number(String(process.argv[3] ?? '').replace(/^E-?/i, ''));
        if (!Number.isFinite(eid)) throw new Error('用法：codemap impact E-12 [--depth 1|2] [--strict]');
        const d = impactData(db, eid, {
          depth: (Number(arg('depth') ?? 2) === 1 ? 1 : 2),
          strict: process.argv.includes('--strict'),
        });
        if (!d) throw new Error(`没有 E-${eid}`);
        process.stdout.write(renderImpact(d, Number(arg('budget') ?? 800)) + '\n');
        return;
      }
      case 'chains': {
        const raw = String(process.argv[3] ?? '');
        const num = /^(?:E-?)?(\d+)$/i.exec(raw)?.[1];
        const hit = num
          ? (db.prepare('SELECT eid, name, type FROM elements WHERE eid = ? AND deleted_at IS NULL').get(Number(num)) as
              | { eid: number; name: string; type: string }
              | undefined)
          : (db
              .prepare("SELECT eid, name, type FROM elements WHERE (name = ? OR ref LIKE ?) AND deleted_at IS NULL LIMIT 1")
              .get(raw, `%#${raw}`) as { eid: number; name: string; type: string } | undefined);
        if (!raw || !hit) throw new Error('用法：codemap chains E-3|符号名 [--max 8] [--focus POS] [--all] [--budget 1600]');
        const report = chainsOf(db, hit.eid, Number(arg('max') ?? 8), process.argv.includes('--all'), arg('focus') ?? '');
        process.stdout.write(renderChains({ eid: hit.eid, name: hit.name }, report, Number(arg('budget') ?? 1600)) + '\n');
        return;
      }
      case 'project': {
        const sub = process.argv[3] ?? 'tree';
        if (sub === 'tree' || sub === 'list') {
          if (sub === 'list') {
            process.stdout.write(JSON.stringify(listProjects(db), null, 2) + '\n');
            return;
          }
          const tree = projectTree(db);
          const lines: string[] = [];
          const walk = (nodes: typeof tree, depth: number): void => {
            for (const n of nodes) {
              const at = n.lastIndexed ? new Date(n.lastIndexed).toLocaleString('sv-SE').slice(0, 16) : '未扫';
              lines.push(`${'  '.repeat(depth)}${n.name}  (${n.elements} 元素 / ${n.modules} 模块 / ${at})  ${n.absRoot}`);
              walk(n.children, depth + 1);
            }
          };
          walk(tree, 0);
          process.stdout.write((lines.length ? lines.join('\n') : '（还没有项目）') + '\n');
          return;
        }
        if (sub === 'merge') {
          const name = process.argv[4];
          const from = (arg('from') ?? '').split(',').map((s) => s.trim()).filter(Boolean);
          if (!name || from.length < 2) throw new Error('用法：codemap project merge C --from A,B [--note "…"] [--root 目录]');
          const r = mergeProjects(db, svc, { name, sources: from, note: arg('note'), root: arg('root') });
          process.stdout.write(JSON.stringify(r, null, 2) + '\n');
          if (!r.ok) process.exitCode = 2;
          return;
        }
        if (sub === 'parent') {
          const child = process.argv[4];
          if (!child) throw new Error('用法：codemap project parent <子> --under <父>｜--root（提升为根）');
          const parent = process.argv.includes('--root') ? null : arg('under') ?? null;
          const r = setProjectParent(db, svc, child, parent);
          process.stdout.write(JSON.stringify(r, null, 2) + '\n');
          if (!r.ok) process.exitCode = 2;
          return;
        }
        if (sub === 'add') {
          const name = process.argv[4];
          const root = arg('root');
          const collection = process.argv.includes('--collection');
          if (!name || (!root && !collection)) {
            throw new Error('用法：codemap project add <名字> --root <目录> [--under <父项目>] [--note "…"] [--summary "…"]｜--collection（无目录集合项目）');
          }
          const r = addProject(db, svc, {
            name,
            root,
            parent: arg('under') ?? null,
            note: arg('note'),
            summary: arg('summary'),
            collection,
          });
          process.stdout.write(JSON.stringify(r, null, 2) + '\n');
          if (!r.ok) process.exitCode = 2;
          return;
        }
        if (sub === 'scan') {
          const name = process.argv[4];
          if (!name) throw new Error('用法：codemap project scan <项目名> [--force] [--scope dsh-workspace]');
          const r = scanProject(db, svc, { scope: arg('scope'), project: name, force: process.argv.includes('--force') });
          process.stdout.write(JSON.stringify(r, null, 2) + '\n');
          if (!r.ok) process.exitCode = 2;
          return;
        }
        throw new Error('用法：codemap project tree|list|add|merge|parent|scan');
      }
      case 'feed': {
        const since = Number(arg('since') ?? 0);
        process.stdout.write(renderChangeFeed(changeFeed(db, since, Number(arg('limit') ?? 8)), Number(arg('budget') ?? 700)) + '\n');
        return;
      }
      // 逻辑变更账本（step1）：plan 落库 + 列表；diff/越界在 step2，不在这里假装有
      case 'logic': {
        const sub = process.argv[3] ?? 'list';
        if (sub === 'whoami') {
          // 只探测、不写库：给 plan/tag 之前先看「现在是谁在跑」
          const id = detectAiIdentity({ chatId: arg('chat') });
          process.stdout.write(process.argv.includes('--json') ? JSON.stringify(id, null, 2) + '\n' : renderIdentity(id));
          if (process.argv.includes('--strict') && id.model === '未标注') process.exitCode = 1;
          return;
        }
        if (sub === 'list' || sub === 'show') {
          if (sub === 'show') {
            const id = Number((process.argv[4] ?? '').replace(/^C-?/i, ''));
            const r = getChange(db, id);
            if (!r.ok) {
              process.stderr.write(`${r.hint}\n`);
              process.exitCode = 1;
              return;
            }
            process.stdout.write(renderPlan(r.data) + '\n');
            return;
          }
          const rows = listChanges(db, Number(arg('limit') ?? 12));
          if (!rows.length) {
            process.stdout.write('还没有变更单。先用 codemap logic plan --intent … --touch … 开一张。\n');
            return;
          }
          process.stdout.write(rows.map((c) => renderPlan(c)).join('\n') + '\n');
          return;
        }
        if (sub === 'plan') {
          // 纸面先行：10+ 条故事靠 --paper 传 JSON（AI 生成一份文件，人对着它点头）
          const paperFile = arg('paper');
          let paper: Record<string, unknown> = {};
          if (paperFile) {
            try {
              paper = JSON.parse(readFileSync(path.resolve(ROOT, paperFile), 'utf8')) as Record<string, unknown>;
            } catch (e) {
              process.stderr.write(`读不了纸面 ${paperFile}：${(e as Error).message}\n`);
              process.exitCode = 1;
              return;
            }
          }
          const pick = <T>(flag: string, key: string): T | undefined => (arg(flag) as T | undefined) ?? (paper[key] as T | undefined);
          // base 写 "HEAD" 要当场解析成 sha：否则这条单会一直跟着"当时的 HEAD"漂移，闸和 diff 都对不上
          const baseRaw = pick<string>('base', 'base');
          const resolvedBase =
            baseRaw === 'HEAD' || baseRaw === '@'
              ? (spawnSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).stdout ?? '').trim() || baseRaw
              : baseRaw;
          // v15：agent 不一样，探测代码不一样。没显式给值时先探测；显式参数优先，探测不到留「未标注」
          const detected = detectAiIdentity({ chatId: arg('chat') });
          const explicitModel = arg('model') ?? (paper['model'] as string | undefined);
          const explicitEffort = arg('effort') ?? (paper['effort'] as string | undefined);
          const aiModel = explicitModel ?? detected.model;
          const aiEffort = explicitEffort ?? detected.effort;
          const aiSource =
            arg('source') ??
            (paper['source'] as string | undefined) ??
            (explicitModel || explicitEffort ? 'manual' : detected.source);
          const r = createPlan(db, {
            intent: arg('intent') ?? String(paper['intent'] ?? ''),
            summary: pick<string>('summary', 'summary'),
            touch: argList('touch').length ? argList('touch') : ((paper['touch'] as string[] | undefined) ?? []),
            notTouch: argList('not-touch').length ? argList('not-touch') : ((paper['notTouch'] as string[] | undefined) ?? []),
            planBefore: pick<string>('before', 'before'),
            planAfter: pick<string>('after', 'after'),
            baseCommit: resolvedBase,
            stories: (paper['stories'] as never) ?? undefined,
            claims: (paper['claims'] as never) ?? undefined,
            source: 'agent',
            // 提交时补记：代码写完了才补纸面。照对话写、不是照代码倒推——所以仍算声明，但要自己承认
            late: process.argv.includes('--late') || paper['late'] === true,
            // 用户原话：逐字抄，不做摘要（页面把它摆在「要动」上面）
            quote: (arg('quote') ?? (paper['quote'] as string | undefined)) ?? undefined,
            quoteNote: (arg('quote-note') ?? (paper['quoteNote'] as string | undefined)) ?? undefined,
            // v14：原话照旧，另存一栏"只讲改代码"的提炼版；模型/思考深度供团队复盘
            intentAi: (arg('intent-ai') ?? (paper['intentAi'] as string | undefined)) ?? undefined,
            aiModel,
            aiEffort,
            // v15：壳身份 + 模型键 + 思考原值 + 来源
            aiAgent: (arg('agent') ?? (paper['agent'] as string | undefined)) ?? detected.agent,
            aiAgentKey: (arg('agent-key') ?? (paper['agentKey'] as string | undefined)) ?? detected.agentKey,
            aiAgentVersion: (arg('agent-version') ?? (paper['agentVersion'] as string | undefined)) ?? detected.agentVersion,
            aiModelKey: (arg('model-key') ?? (paper['modelKey'] as string | undefined)) ?? detected.modelKey,
            aiEffortRaw: (arg('effort-raw') ?? (paper['effortRaw'] as string | undefined)) ?? detected.effortRaw,
            aiSource,
          }, projectIdForRoot(db, ROOT));
          if (!r.ok) {
            process.stderr.write(`${r.hint}\n`);
            process.exitCode = 1;
            return;
          }
          const got = getChange(db, r.data.id);
          process.stdout.write(
            (got.ok ? renderPlan(got.data) : `C-${r.data.id}`) +
              `\n✔ 已落库 status=draft；人看过没问题就：codemap logic confirm ${r.data.id}\n`,
          );
          return;
        }
        if (sub === 'confirm') {
          // 人点头：把纸面冻结。冻结后声明不许改，改了哈希就对不上
          const id = Number((process.argv[4] ?? arg('change') ?? '').replace(/^C-?/i, ''));
          if (!Number.isFinite(id) || id <= 0) {
            process.stderr.write('用法：codemap logic confirm <C-号>   （确认即冻结，之后纸面不可改）\n');
            process.exitCode = 1;
            return;
          }
          const r = confirmPlan(db, id, 'human');
          if (!r.ok) {
            process.stderr.write(`${r.hint}\n`);
            process.exitCode = 1;
            return;
          }
          process.stdout.write(`✔ C-${id} 纸面已冻结（hash ${r.data.frozenHash}）\n`);
          for (const w of r.data.warnings) process.stdout.write(`⚠ ${w}\n`);
          if (r.data.stories.length) {
            for (const s of r.data.stories) {
              process.stdout.write(`  ${s.key} ${s.title}${s.claim ? ` —— ${s.claim}` : '（没写 before→after）'}\n`);
            }
          }
          process.stdout.write(`下一步：写代码 → codemap logic diff --change ${id} --base <起点> --apply\n`);
          return;
        }
        if (sub === 'group') {
          // 故事分组：把 N 个单元压成"必读 N 个 + 其余折叠"
          const want = Number((arg('change') ?? process.argv[4] ?? '').replace(/^C-?/i, ''));
          const pickId = Number.isFinite(want) && want > 0 ? want : listChanges(db, 80).find((c) => c.hasPlan)?.id;
          if (!pickId) {
            process.stderr.write('没有可归组的变更单：先 codemap logic plan …（没有声明就分不出故事）\n');
            process.exitCode = 1;
            return;
          }
          const one = getChange(db, pickId);
          if (!one.ok) {
            process.stderr.write(`${one.hint}\n`);
            process.exitCode = 1;
            return;
          }
          const report = groupChange(db, ROOT, one.data);
          process.stdout.write(
            (process.argv.includes('--json') ? JSON.stringify(report, null, 2) : renderGroups(report)) + '\n',
          );
          return;
        }
        if (sub === 'split') {
          // 拆解自检：故事之间靠行范围分开；重叠＝分不开，应合并
          const want = Number((arg('change') ?? process.argv[4] ?? '').replace(/^C-?/i, ''));
          const pickId = Number.isFinite(want) && want > 0 ? want : listChanges(db, 80).find((c) => c.hasPlan)?.id;
          if (!pickId) {
            process.stderr.write('没有可自检的变更单：先 codemap logic plan …\n');
            process.exitCode = 1;
            return;
          }
          const one = getChange(db, pickId);
          if (!one.ok) {
            process.stderr.write(`${one.hint}\n`);
            process.exitCode = 1;
            return;
          }
          const report = checkSplit(one.data);
          process.stdout.write((process.argv.includes('--json') ? JSON.stringify(report, null, 2) : renderSplit(report)) + '\n');
          if (!report.ok) process.exitCode = 1;
          return;
        }
        if (sub === 'audit') {
          // 回审：纸面逐条 → 兑现/落空/无法判定，外加"没写在纸面上的语义变化"
          const want = Number((arg('change') ?? process.argv[4] ?? '').replace(/^C-?/i, ''));
          const pickId = Number.isFinite(want) && want > 0 ? want : listChanges(db, 80).find((c) => c.hasPlan)?.id;
          if (!pickId) {
            process.stderr.write('没有可回审的变更单：先 codemap logic plan …\n');
            process.exitCode = 1;
            return;
          }
          const one = getChange(db, pickId);
          if (!one.ok) {
            process.stderr.write(`${one.hint}\n`);
            process.exitCode = 1;
            return;
          }
          const report = auditChange(db, ROOT, one.data);
          process.stdout.write(
            (process.argv.includes('--json') ? JSON.stringify(report, null, 2) : renderAudit(report)) + '\n',
          );
          return;
        }
        if (sub === 'adopt') {
          // 追认：事后反查出一段没走逻辑 diff 的改动，补一条"只有实测、没有声明"的账
          const ref = (process.argv[4] ?? arg('sha') ?? '').trim();
          if (!ref || ref.startsWith('--')) {
            process.stderr.write('用法：codemap logic adopt <提交sha> [--intent "一句话"]\n');
            process.exitCode = 1;
            return;
          }
          const r = adoptCommit(db, ROOT, ref, arg('intent'));
          if (!r.ok) {
            process.stderr.write(`追认失败：${r.hint}\n`);
            process.exitCode = 2;
            return;
          }
          process.stdout.write(
            `✔ 已记 C-${r.id}（追认单，${r.files} 文件 · ${r.units} 单元）${r.sha?.slice(0, 8)}\n` +
              `  没有声明：只能看"改了什么"，不能当验收。看：codemap logic show ${r.id}\n`,
          );
          return;
        }
        if (sub === 'gaps') {
          // 缺口：git log 里有、账本里没有的提交。动了代码的才点出来。
          const limit = Number(arg('limit') ?? 300);
          const r = gapReport(db, ROOT, Number.isFinite(limit) && limit > 0 ? limit : 300);
          process.stdout.write((process.argv.includes('--json') ? JSON.stringify(r, null, 2) : renderGaps(r)) + '\n');
          return;
        }
        if (sub === 'tag') {
          // 补记/修正：提炼版、壳、模型、思考深度。纸面冻结后也能改——这些不是声明
          const id = Number((process.argv[4] ?? arg('change') ?? '').replace(/^C-?/i, ''));
          if (!Number.isFinite(id) || id <= 0) {
            process.stderr.write(
              '用法：codemap logic tag <C-号> [--intent-ai "…"] [--model "…"] [--effort "…"] ' +
                '[--agent "…"] [--agent-key "…"] [--agent-version "…"] [--model-key "…"] [--effort-raw "…"] [--source "…"] [--auto]\n',
            );
            process.exitCode = 1;
            return;
          }
          const sets: string[] = [];
          const vals: Array<string> = [];
          const seen = new Set<string>();
          const put = (col: string, v: string | undefined, flag: string) => {
            if (v === undefined || seen.has(col)) return;
            seen.add(col);
            sets.push(`${col} = ?`);
            vals.push(v);
            process.stdout.write(`  ${flag} = ${v}\n`);
          };
          put('intent_ai', arg('intent-ai'), 'intent_ai');
          put('ai_model', arg('model'), 'ai_model');
          put('ai_effort', arg('effort'), 'ai_effort');
          put('ai_agent', arg('agent'), 'ai_agent');
          put('ai_agent_key', arg('agent-key'), 'ai_agent_key');
          put('ai_agent_version', arg('agent-version'), 'ai_agent_version');
          put('ai_model_key', arg('model-key'), 'ai_model_key');
          put('ai_effort_raw', arg('effort-raw'), 'ai_effort_raw');
          put('ai_source', arg('source'), 'ai_source');

          if (process.argv.includes('--auto')) {
            // 只补空字段：不覆盖历史上人工改过的模型/思考深度
            const cur = db
              .prepare('SELECT ai_agent, ai_agent_key, ai_agent_version, ai_model, ai_effort, ai_model_key, ai_effort_raw, ai_source FROM changes WHERE id = ?')
              .get(id) as Record<string, string | null> | undefined;
            if (!cur) {
              process.stderr.write(`没有 C-${id}\n`);
              process.exitCode = 1;
              return;
            }
            const det = detectAiIdentity({ chatId: arg('chat') });
            const fill = (col: string, current: string | null | undefined, v: string | undefined) => {
              if ((!current || current === '未标注') && v && v !== '未标注') put(col, v, col);
            };
            fill('ai_agent', cur.ai_agent, det.agent);
            fill('ai_agent_key', cur.ai_agent_key, det.agentKey);
            fill('ai_agent_version', cur.ai_agent_version, det.agentVersion);
            fill('ai_model', cur.ai_model, det.model);
            fill('ai_effort', cur.ai_effort, det.effort);
            fill('ai_model_key', cur.ai_model_key, det.modelKey);
            fill('ai_effort_raw', cur.ai_effort_raw, det.effortRaw);
            fill('ai_source', cur.ai_source, det.source);
          }

          if (!sets.length) {
            process.stderr.write('没有要改的字段：给 --model / --effort / --agent… 至少一个，或加 --auto\n');
            process.exitCode = 1;
            return;
          }
          const r = db.prepare(`UPDATE changes SET ${sets.join(', ')} WHERE id = ?`).run(...vals, id);
          if (!Number(r.changes)) {
            process.stderr.write(`没有 C-${id}\n`);
            process.exitCode = 1;
            return;
          }
          process.stdout.write(`✔ C-${id} 已补记（不参与 frozen_hash，纸面声明不受影响）\n`);
          return;
        }
        if (sub === 'export') {
          // 逻辑 diff 落成仓内 JSON：跟代码一起提交、一起同步
          const all = process.argv.includes('--all');
          const want = Number((process.argv[4] ?? arg('change') ?? '').replace(/^C-?/i, ''));
          if (!all && (!Number.isFinite(want) || want <= 0)) {
            process.stderr.write('用法：codemap logic export <C-号> [--out 目录] [--with-quote]   （或 --all 导全部）\n');
            process.exitCode = 1;
            return;
          }
          const ids = all ? listChanges(db, 500).map((c) => c.id) : [want];
          let failed = 0;
          for (const id of ids) {
            const r = writeLedgerJson(db, ROOT, id, {
              withQuote: process.argv.includes('--with-quote'),
              outDir: arg('out') ?? null,
            });
            if (!r.ok) {
              process.stderr.write(`C-${id}：${r.hint}\n`);
              failed++;
              continue;
            }
            process.stdout.write(renderExport(r) + '\n');
          }
          if (failed) process.exitCode = 1;
          return;
        }
        if (sub === 'import') {
          // 把别机导出的账本合进来：按 uid 去重，不覆盖本机记录
          const target = (process.argv[4] ?? arg('path') ?? '').trim();
          if (!target || target.startsWith('--')) {
            process.stderr.write('用法：codemap logic import <文件|目录> [--project 名称|id] [--dry-run]\n');
            process.exitCode = 1;
            return;
          }
          const s = importLedgerPath(db, ROOT, target, {
            project: arg('project') ?? null,
            dryRun: process.argv.includes('--dry-run'),
          });
          process.stdout.write(renderImport(s) + '\n');
          if (s.failed.length) process.exitCode = 2;
          return;
        }
        if (sub === 'archive') {
          // 归档：回审过了才提交；过不了就把原因摆出来，别口头宣布"好了"
          const want = Number((arg('change') ?? process.argv[4] ?? '').replace(/^C-?/i, ''));
          const pickId = Number.isFinite(want) && want > 0 ? want : listChanges(db, 80).find((c) => c.hasPlan)?.id;
          if (!pickId) {
            process.stderr.write('没有可归档的变更单：先 codemap logic plan …\n');
            process.exitCode = 1;
            return;
          }
          const one = getChange(db, pickId);
          if (!one.ok) {
            process.stderr.write(`${one.hint}\n`);
            process.exitCode = 1;
            return;
          }
          const r = archiveChange(db, ROOT, one.data, { dryRun: process.argv.includes('--dry-run'), message: arg('message') ?? undefined });
          process.stdout.write(renderArchive(r) + '\n');
          if (!r.ok) process.exitCode = 2;
          return;
        }
        if (sub === 'slots') {
          // 六槽位：一句逻辑＝一条断言。--base 给了就并排「原来 vs 现在」
          const ref = (process.argv[4] ?? arg('ref') ?? '').trim();
          if (!ref || ref.startsWith('--')) {
            process.stderr.write('用法：codemap logic slots src/core/logic-diff.ts#diffUnits [--base <sha>] [--json]\n');
            process.exitCode = 1;
            return;
          }
          const [file, unitRaw] = ref.split('#', 2);
          const unit = unitRaw?.trim() || null;
          const now = slotsFor(db, ROOT, { path: file!, unit });
          if ('error' in now) {
            process.stderr.write(`${now.error}\n`);
            process.exitCode = 1;
            return;
          }
          const base = arg('base');
          if (base) {
            const was = slotsFor(db, ROOT, { path: file!, unit, commit: base });
            if ('error' in was) {
              process.stderr.write(`${was.error}\n`);
              process.exitCode = 1;
              return;
            }
            process.stdout.write(
              process.argv.includes('--json')
                ? JSON.stringify({ before: was, after: now, changed: diffSlots(was, now) }, null, 2) + '\n'
                : renderSlotDiff(was, now) + '\n',
            );
            return;
          }
          process.stdout.write((process.argv.includes('--json') ? JSON.stringify(now, null, 2) : renderSlots(now)) + '\n');
          return;
        }
        if (sub === 'diff' || sub === 'check') {
          // 实测：git diff → 逻辑单元 → 越界。check 只列越界（warn 级，永远 exit 0）
          const want = Number((arg('change') ?? '').replace(/^C-?/i, ''));
          const pick = Number.isFinite(want) && want > 0 ? want : listChanges(db, 80).find((c) => c.hasPlan)?.id;
          if (!pick) {
            process.stderr.write('没有可核对的变更单：先 codemap logic plan --intent … --touch …（没有声明就没有越界可判）\n');
            process.exitCode = 1;
            return;
          }
          const one = getChange(db, pick);
          if (!one.ok) {
            process.stderr.write(`${one.hint}\n`);
            process.exitCode = 1;
            return;
          }
          const g = gitDiff(ROOT, {
            base: arg('base') ?? one.data.baseCommit ?? undefined,
            head: arg('head'),
            staged: process.argv.includes('--staged'),
          });
          // 账本是项目账：同仓库其他目录的改动默认不计入（否则 clm-local 之类未提交删除会淹没真信号）
          const wholeRepo = process.argv.includes('--whole-repo');
          const files = wholeRepo ? g.files : g.files.filter((f) => !f.outside);
          const outsideCount = g.files.length - files.length;
          if (!files.length) {
            process.stdout.write(`C-${pick}：${g.base} → ${g.head} 没有本项目内的代码改动。\n`);
            return;
          }
          const units = diffUnits(db, ROOT, files, g.base);
          const report = scopeReport(
            db,
            units,
            { touch: one.data.declaredTouch, notTouch: one.data.declaredNotTouch },
            g.base,
            g.head,
          );
          report.outOfRepo = outsideCount;
          report.staleFiles = staleFiles(db, ROOT, [...new Set(files.filter((f) => !f.outside).map((f) => f.path))]);
          const head = renderPlan(one.data);
          if (sub === 'check') {
            const flagged = report.units.filter((u) => u.outOfScope || u.inNotTouch);
            // 没有经确认的纸面就不给结论：AI 自己写、自己判，等于没判
            const sign = one.data.confirmedAt
              ? ''
              : `C-${pick} 没有经确认的纸面（status=${one.data.status ?? '空'}）：以下只是观察，不能当验收依据。先 codemap logic confirm ${pick}\n`;
            const body = flagged.length
              ? flagged
                  .map((u) => `⚠ ${u.inNotTouch ? '声明不动' : '声明外'} ${u.path}${u.name ? '#' + u.name : '(文件级)'}:${u.start}-${u.end}`)
                  .join('\n') + `\n（${flagged.length} 处；warn 级，不阻塞）\n`
              : '';
            process.stdout.write(sign + body);
            return; // 永远 exit 0（先证明误报率，再谈闸）
          }
          process.stdout.write(renderScope(report, head) + '\n');
          if (process.argv.includes('--apply')) {
            saveScopeReport(db, pick, report, /^[0-9a-f]{7,40}$/i.test(g.head) ? g.head : null);
            process.stdout.write(`✔ 已落库 C-${pick}（status=applied，${report.units.length} 个单元）\n`);
          } else {
            process.stdout.write('（预演：加 --apply 才写 change_units）\n');
          }
          return;
        }
        if (sub === 'gate') {
          // 提交闸：暂存区有代码，就必须有一条 base=当前 HEAD、覆盖这些文件的变更单
          if (process.argv.includes('--install')) {
            const r = installHook(ROOT);
            process.stdout.write((r.ok ? '✔ ' : '✖ ') + (r.hint || '装不上') + '\n');
            if (!r.ok) process.exitCode = 1;
            return;
          }
          const r = gateStaged(db, ROOT);
          if (process.argv.includes('--json')) {
            process.stdout.write(JSON.stringify(r, null, 2) + '\n');
          } else {
            process.stdout.write((r.ok ? '✔ 逻辑闸通过：' + r.hint : '✖ 逻辑闸拦下（这次提交没有逻辑 diff）\n' + r.hint) + '\n');
          }
          if (!r.ok) process.exitCode = 1;
          return;
        }
        throw new Error('用法：codemap logic whoami|plan|confirm|list|show|diff|check|slots|group|split|audit|archive|gaps|adopt|gate|tag|export|import（whoami 支持 --json/--chat；plan 支持 --paper <纸面.json> --late --intent-ai --model --effort --agent --model-key --effort-raw --source；gate 支持 --install）');
      }
      case 'roadmap': {
        process.stdout.write(renderRoadmap(roadmapData(db, Number(arg('limit') ?? 3)), Number(arg('budget') ?? 700)) + '\n');
        return;
      }
      case 'constraints': {
        const sub = process.argv[3];
        // v3-c 收尾闸子命令：check（永远 exit 0，warn 级）/ supersede（合法改约束出口，必带 reason）
        if (sub === 'check') {
          const rest = process.argv.slice(4);
          const flags = rest.filter((a) => a.startsWith('--'));
          const pos = rest.filter((a) => !a.startsWith('--'));
          let files = pos.map((p) => p.replace(/\\/g, '/'));
          if (flags.includes('--staged')) files = [...files, ...stagedFiles(ROOT)];
          // --changed：收尾闸的日常用法（今天实测的毛刺：以前只吃显式文件列表，逼人自己拼 git diff）
          if (flags.includes('--changed')) files = [...files, ...shellChangedFiles(ROOT)];
          if (!files.length) {
            process.stderr.write('用法：codemap constraints check <文件...|--staged|--changed> [--assert]（白名单断言闸；不加 --assert 只做形态 warn）\n');
            process.exitCode = 1;
            return;
          }
          const r = gateCheck(db, ROOT, [...new Set(files)], {
            assert: flags.includes('--assert'),
            budgetMs: Number(arg('budget-ms') ?? 60000),
            maxReds: Number(arg('max-reds') ?? 5),
          });
          process.stdout.write(renderGate(r) + '\n');
          return; // warn 级：核验不改退出码（D32/v2 §9）
        }
        if (sub === 'supersede') {
          const eidRaw = process.argv[4] ?? '';
          const eid = Number(String(eidRaw).replace(/^E-?/i, ''));
          if (!Number.isFinite(eid)) {
            process.stderr.write('用法：codemap constraints supersede E-<号> --reason "为什么改约束"\n');
            process.exitCode = 1;
            return;
          }
          const res = runBatch(db, 'constraint.supersede', { eid }, () => supersedeConstraint(svc, db, eid, arg('reason')));
          process.stdout.write((res.ok ? '✔ ' : '⚠ ') + res.hint + '\n');
          if (!res.ok) process.exitCode = 1;
          return;
        }
        /**
         * restate：**改正文不换号**（2026-10-27）。declare 的 ref 里带正文哈希，正文一改 slot 就变——
         * 直接再 declare 会新建一条（新 E 号），而代码注释的 ② 还指着旧的。改规矩正文走这一条命令。
         */
        if (sub === 'restate') {
          const eid = Number(String(process.argv[4] ?? '').replace(/^E-?/i, ''));
          const stmt = arg('statement');
          if (!Number.isFinite(eid) || eid <= 0 || !stmt) {
            process.stderr.write('用法：codemap constraints restate E-<号> --statement "改写后的约束正文"（E 号不变，ref 同步）\n');
            process.exitCode = 1;
            return;
          }
          const res = restateDeclaredConstraint(svc, db, eid, stmt);
          process.stdout.write((res.ok ? '✔ ' : '⚠ ') + res.hint + '\n');
          if (!res.ok) process.exitCode = 1;
          return;
        }
        const q = process.argv.slice(3).filter((a) => !a.startsWith('--'))[0] ?? '';
        const kind = arg('kind');
        process.stdout.write(
          renderConstraints(
            constraintsData(db, { query: q, kind, tier: arg('tier'), limit: Number(arg('limit') ?? 8) }),
            Number(arg('budget') ?? 900),
          ) + '\n',
        );
        return;
      }
      case 'bugfix': {
        const sub = process.argv[3] ?? 'list';
        if (sub === 'add') {
          const sites = (arg('site') ?? '')
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean);
          if (arg('eid')) sites.push(arg('eid')!);
          const r = recordBugfix(svc, db, {
            symptom: arg('symptom') ?? '',
            statement: arg('statement') ?? '',
            sites,
            kind: arg('kind'),
            commit: arg('commit'),
            fix: arg('fix'),
            repro: arg('repro'),
            test: arg('test'),
            attention: arg('attention'),
            protects: arg('protects'),
            author: (arg('author') as 'agent' | 'human' | undefined) ?? 'human',
          });
          if (!r.ok) {
            process.stderr.write(`⚠️ ${r.reason}: ${r.hint}\n`);
            process.exitCode = 2;
            return;
          }
          process.stdout.write(renderBugfixRecord(r.data) + '\n');
          return;
        }
        if (sub === 'list') {
          const rows = listBugfixes(db, arg('project'));
          if (!rows.length) {
            process.stdout.write('没有 L1 事故约束（codemap bugfix add ...）\n');
            return;
          }
          process.stdout.write(
            rows
              .map((r) => `E-${r.eid} ${r.kind} ${r.statement.slice(0, 90)}${r.commit ? ` ←${r.commit}` : ''} @ ${r.site}`)
              .join('\n') + '\n',
          );
          return;
        }
        throw new Error('用法：codemap bugfix add --symptom "…" --statement "…" --site file#symbol [--commit h] [--repro "…"] [--test "…"] [--kind FRAME]｜codemap bugfix list [--project 名]');
      }
      case 'infer': {
        const eid = Number(String(process.argv[3] ?? '').replace(/^E-?/i, ''));
        if (!Number.isFinite(eid) || eid <= 0) throw new Error('用法：codemap infer E-<事故约束号> [--max 5] [--verify] [--minimal] [--save]');
        const r = inferConstraints(db, svc, eid, { max: Number(arg('max') ?? 5) });
        if (!r.ok) {
          process.stderr.write(`⚠️ ${r.reason}: ${r.hint}\n`);
          process.exitCode = 2;
          return;
        }
        const verify = process.argv.includes('--verify') ? verifyWholeFix(r.data) : undefined;
        const minimal = process.argv.includes('--minimal') ? minimizeCandidates(r.data) : undefined;
        const saved = process.argv.includes('--save') ? saveInferCandidates(svc, db, r.data) : undefined;
        process.stdout.write(renderInfer(r.data, verify, saved, Number(arg('budget') ?? 1600), minimal) + '\n');
        return;
      }
      case 'shell': {
        // v3 外壳（2026-10-26）／v3-b 改登记表制（2026-10-27）：
        // mount（登记表加一条，**不碰代码文件**）/ check（标注↔形态核验，永远 exit 0）/ import（ok 标注入库 candidate）/ sync（对账框架哈希）/ list（看表）
        const sub = process.argv[3] ?? 'check';
        const rest = process.argv.slice(4);
        // `shell bodies` 不按文件工作（它列的是库里"正文待补"的申报），所以要在收集文件**之前**分流
        if (sub === 'bodies') {
          const u = findUnfilledDeclared(db);
          process.stdout.write(renderUnfilled(u, Number(arg('budget') ?? 3000)) + '\n');
          return;
        }
        // 带值选项（--models/--budget/--budget-ms/--max-reds）：其值不得混进位置参数
        const VALUE_OPTS = new Set(['--models', '--budget', '--budget-ms', '--max-reds']);
        const pos: string[] = [];
        const flags: string[] = [];
        for (let i = 0; i < rest.length; i++) {
          const a = rest[i]!;
          if (a.startsWith('--')) {
            flags.push(a);
            if (VALUE_OPTS.has(a) && rest[i + 1] && !rest[i + 1]!.startsWith('--')) i++;
          } else pos.push(a);
        }
        const ri = rest.indexOf('--models');
        const modelsArg = ri >= 0 && rest[ri + 1] && !rest[ri + 1]!.startsWith('--') ? rest[ri + 1] : undefined;
        let files: string[] = pos.map((p) => path.resolve(ROOT, p));
        /**
         * 目录参数（设计 v3 §8 写的是 `mount <files|dir>`；2026-10-26 才补上实现——
         * 此前 `shell mount docs` 直接 EISDIR 崩，还带 exit 0 的假成功）。
         * 只展开 `code_locations` 里**已抽取**的代码文件：不扫 node_modules、不猜后缀；
         * 目录里没有登记文件的如实报出来，不静默跳过。
         */
        const emptyDirs: string[] = [];
        if (!flags.includes('--changed') && !flags.includes('--mounted')) {
          /**
           * `code_locations.path` 是**相对项目根**的，而"项目根"的写法不统一：本仓实测
           * `projects.root='dsh-CodeMap-MCP'`（相对 workspace），夹具里却写成绝对路径。
           * 所以对每个候选根都试一遍，**用文件是否存在来裁决**，不猜；拼不出存在的文件就跳过
           * （宁漏不错，与 shell 的"只列不代写"同款）。
           */
          const rowsCL = db
            .prepare(
              `SELECT DISTINCT cl.path FROM code_locations cl
               JOIN elements e ON e.eid = cl.eid
               WHERE cl.path IS NOT NULL`,
            )
            .all() as Array<{ path: string }>;
          const roots = resolveRoots(db);
          const bases = [...new Set([ROOT, ...roots.projects.map((p) => p.root)])];
          // 同一文件在 code_locations 里出现多次（一个符号一行）→ 按**绝对路径**去重
          const absSet = new Map<string, true>();
          for (const r of rowsCL) {
            for (const base of bases) {
              const abs = path.isAbsolute(r.path) ? r.path : path.join(base, r.path);
              if (existsSync(abs)) absSet.set(abs.replace(/\\/g, '/'), true);
            }
          }
          const known = [...absSet.keys()];
          const expanded: string[] = [];
          for (const f of files) {
            let isDir = false;
            try {
              isDir = statSync(f).isDirectory();
            } catch {
              isDir = false;
            }
            if (!isDir) {
              expanded.push(f);
              continue;
            }
            // 目录参数按绝对路径前缀比；rel === '' 表示挂项目根（`shell mount .`）→ 全部已抽取文件
            const dirAbs = path.resolve(f).replace(/\\/g, '/').replace(/\/+$/, '');
            const hits = known.filter((k) => k === dirAbs || k.startsWith(`${dirAbs}/`));
            if (!hits.length) emptyDirs.push(path.relative(ROOT, f).replace(/\\/g, '/') || '（项目根）');
            for (const h of hits.sort()) expanded.push(h);
          }
          files = [...new Set(expanded)];
        }
        if (flags.includes('--changed')) files = shellChangedFiles(ROOT).map((p) => path.join(ROOT, p));
        if (flags.includes('--mounted') || flags.includes('--registered') || ((sub === 'strip' || sub === 'stamp') && flags.includes('--all'))) {
          const reg = shellRegisteredFiles(ROOT);
          files = reg.paths.map((p) => path.join(ROOT, p));
          if (reg.note) process.stderr.write(`⚠ ${reg.note}\n`);
          for (const d of reg.dangling) process.stderr.write(`⚠ 登记表里有条目但文件已不在：${d}（要清就从 codemap.shell.json 删掉那一条）\n`);
        }
        /**
         * stamp＝**按库里的编号覆盖标注行的 ②**（用户 2026-10-27：先按最新编号覆盖一次；之后按"多数没变化的行＝基准"保持号不变）。
         * 只改编号两处（② 与 ④命令里的 E 号），角色/缩进/结束标记原样；找不到唯一基准的不猜、列出来。
         */
        if (sub === 'stamp') {
          const dryRun = flags.includes('--dry-run');
          const rs = files.map((f) => stampFile(ROOT, db, f, { dryRun }));
          process.stdout.write(renderStamp(rs, dryRun) + '\n');
          return;
        }
        /**
         * strip＝**还原为无 shell 的代码侧**：整行删标注，
         * 只删"注释符后第一个字就是 @ctl、同行有 @ctl-end"的行；行内嵌/旧 v2/缺结束标记的一律不代删、列出来。
         * 它**不**动登记表、也不动库里那条约束（退登记走 unmount，退约束走 orphans --apply / supersede）。
         */
        if (sub === 'strip') {
          const dryRun = flags.includes('--dry-run');
          const rs = files.map((f) => stripAnnotations(ROOT, f, { dryRun }));
          process.stdout.write(renderStrip(rs, dryRun) + '\n');
          return;
        }
        // list＝看登记表本身，没有文件也要能看（"根下管了哪些文件"就是这一张表）
        if (sub === 'list') {
          const target = pos.length ? path.resolve(ROOT, pos[0]!) : ROOT;
          const regPath = registryPathNear(target);
          const reg = regPath ? loadRegistryFile(regPath).reg : null;
          if (!reg) {
            process.stdout.write(`${pos.length ? '这个位置之上没有' : '项目根没有'} ${SHELL_REGISTRY_FILE}：${target}（跑 codemap shell mount <文件> 建第一张）\n`);
            return;
          }
          process.stdout.write(
            `${reg.file} · 协议 v${reg.version}（当前 v${SHELL_PROTOCOL_VERSION}）· framework:${reg.framework} · updated:${reg.updated || '—'} · 纳管 ${reg.entries.length} 个文件\n`,
          );
          for (const e of reg.entries) {
            const abs = path.join(reg.dir, e.path);
            const st = shellStatusFor(abs);
            let body = '';
            try {
              body = readFileSync(abs, 'utf8');
            } catch {
              body = '';
            }
            const anns = body ? parseCtlAnnotations(body) : [];
            process.stdout.write(
              `  ${body ? '' : '⚠ 文件已不在 '}${e.path} · models:${e.models === 'auto' ? 'auto' : e.models.join(',')} · since:${e.since || '—'} · @ctl ${anns.length} 条${st.legacyHeader ? ` · 残留 v1 壳块 L${st.legacyHeader}` : ''}\n`,
            );
          }
          process.stdout.write('next 核验 `codemap shell check --mounted`；解除纳管 `codemap shell unmount <文件>`（只删这一条）；整仓还原为无 shell `codemap shell strip --all`（删标注行，不碰业务代码）\n');
          return;
        }
        // why＝注释里 ④ 那句命令：把这行标注当场翻译给不认识协议的读者看（类别/E 号/行角色/命令）；
        //      也认 E 号（`codemap shell why E-9170`）——答"这条约束在代码里守哪儿"，E 号不随编辑漂
        if (sub === 'why') {
          const target = pos[0];
          if (!target) {
            process.stderr.write('用法：codemap shell why <文件>[:<行>]｜codemap shell why E-<号>\n');
            process.exitCode = 1;
            return;
          }
          const eidArg = /^E-?(\d+)$/i.exec(target.trim());
          if (eidArg) {
            process.stdout.write(renderShellWhyEid(shellWhyEid(ROOT, db, Number(eidArg[1])), Number(arg('budget') ?? 2600)) + '\n');
            return;
          }
          const m = /^(.*?):(\d+)$/.exec(target.replace(/\\/g, '/'));
          const relArg = m ? m[1]! : target;
          const lineArg = m ? Number(m[2]) : undefined;
          const abs = path.resolve(ROOT, relArg);
          if (!existsSync(abs)) {
            process.stderr.write(`⚠ 找不到文件：${relArg}（相对项目根 ${ROOT}）\n`);
            process.exitCode = 1;
            return;
          }
          process.stdout.write(renderShellWhy(shellWhy(ROOT, abs, db, lineArg), Number(arg('budget') ?? 2600)) + '\n');
          return;
        }
        /**
         * orphans ＝ **另一半**（2026-10-27）：库里声明的规矩，代码里那些标注还在吗？
         * 删标注（或 strip）之后，库里那条 declared 不会自动降级 —— 以前只能靠人记得 supersede。
         * 这里：扫出来 → 默认只报；--apply 时 orphan→retired（带 reason，不删数据）、moved→按现有标注重写 sites。
         */
        if (sub === 'orphans') {
          const before = findOrphanDeclared(ROOT, db);
          const fix = flags.includes('--apply')
            ? (runBatch(db, 'shell.orphans', { n: before.length }, () =>
                applyOrphanFixes(ROOT, db, svc, before, { includeUnmanaged: flags.includes('--unmanaged') }),
              ) as OrphanFixResult)
            : null;
          const rows = fix ? findOrphanDeclared(ROOT, db) : before;
          process.stdout.write(renderOrphans(rows, fix, Number(arg('budget') ?? 3000)) + '\n');
          return;
        }
        if (!files.length) {
          const why = emptyDirs.length ? `⚠ 目录里没有已抽取的代码文件：${emptyDirs.join(', ')}（先跑 codemap extract）\n` : '';
          process.stderr.write(
            `用法：codemap shell mount|unmount|check|import|sync|list|why|stamp|strip|orphans <文件|目录...|--changed|--mounted|--all> [--models auto|M01,M05] [--dry-run] [--apply] [--unmanaged] [--budget n]
      why 也认 E 号：codemap shell why E-9170（这条约束在代码里守哪儿）\n${why}`,
          );
          process.exitCode = 1;
          return;
        }
        const relOf = (f: string) => path.relative(ROOT, f).replace(/\\/g, '/');
        /**
         * --dry-run：**只读预检**。纳管很便宜（登记表加一条），但**登记≠送达**——
         * 真正送到眼前的是 @ctl 标注行。先看清"哪些文件值不值得标"，再决定登不登。
         */
        if (flags.includes('--dry-run')) {
          const rows = files.map((f) => {
            const rel = relOf(f);
            const mounted = shellStatusFor(f).mounted;
            const cons = db
              .prepare(
                `SELECT c.eid,
                        (SELECT json_extract(value,'$') FROM element_fields WHERE eid=c.eid AND key='kind') kind
                 FROM elements c JOIN element_fields sf ON sf.eid=c.eid AND sf.key='site'
                 WHERE c.type='constraint' AND c.deleted_at IS NULL AND json_extract(sf.value,'$') LIKE ?
                 ORDER BY (CASE WHEN (SELECT json_extract(value,'$') FROM element_fields WHERE eid=c.eid AND key='tier')='bugfix' THEN 0 ELSE 1 END), c.eid`,
              )
              .all(`${rel}:%`) as Array<{ eid: number; kind: string | null }>;
            return { rel, mounted, n: cons.length, top: cons.slice(0, 3).map((r) => `E-${r.eid}${r.kind ? ' ' + r.kind : ''}`) };
          });
          process.stdout.write(`shell mount --dry-run · ${rows.length} 文件（**未写任何文件**）\n`);
          for (const r of rows) {
            process.stdout.write(`  ${r.mounted ? '已登记' : '未登记'} ${r.rel} · 约束 ${r.n} 条${r.top.length ? ` · 建议先标 ${r.top.join(' / ')}` : ''}\n`);
          }
          process.stdout.write('next 真登记就去掉 --dry-run（只写 codemap.shell.json，代码文件一个字节都不动）；登记完**只补即将触碰的段落**，别全量回填（设计 §91）；覆盖靠标注，不靠登记\n');
          if (emptyDirs.length) process.stdout.write(`⚠ 目录里没有已抽取的代码文件：${emptyDirs.join(', ')}\n`);
          return;
        }
        if (sub === 'mount' || sub === 'unmount') {
          let bad = 0;
          for (const f of files) {
            const relOut = relOf(f);
            try {
              if (sub === 'mount') {
                const r = shellMountFile(ROOT, f, { models: modelsArg });
                process.stdout.write(
                  `mount ${relOut} → ${r.action}${r.line ? ` ${SHELL_REGISTRY_FILE} L${r.line}` : ''} · models:${r.models === 'auto' ? 'auto' : r.models.join(',')}${r.legacyHeader ? `（另：文件头 L${r.legacyHeader} 有 v1 残留壳块注释，已失效，可删可不删）` : ''}\n`,
                );
              } else {
                const r = shellUnmountFile(ROOT, f);
                process.stdout.write(
                  `unmount ${relOut} → ${r.action}${r.line ? ` L${r.line}` : ''}${r.action === 'unregistered' ? `（已从 ${path.basename(r.registry ?? '')} 删除；代码文件没动过，@ctl 标注行与已入库约束不受影响）` : '（登记表里本来就没有这一条）'}\n`,
                );
              }
            } catch (e) {
              // 以前 EISDIR 会吐一屏 stack 且退出码 0（假成功）；现在一句话、判失败
              const code = String((e as { code?: string }).code ?? '');
              const msg = code === 'EISDIR' ? '这是个目录' : String((e as Error).message ?? e).slice(0, 120);
              process.stderr.write(`⚠ ${relOut}：${msg}\n`);
              bad += 1;
            }
          }
          if (bad) process.exitCode = 1;
          process.stdout.write('next 立规矩时随手在代码里补一行 `// @ctl <Mxx> <E号|-> <这一行的角色> · codemap shell why <E号> @ctl-end`（正文不进注释）；收尾 codemap shell check --changed；确认后 shell import 入库\n');
          return;
        }
        if (sub === 'check' || sub === 'report') {
          const reports = files.map((f) => shellCheckFile(ROOT, f));
          process.stdout.write(renderShellCheck(reports, Number(arg('budget') ?? 4000)) + '\n');
          // 两半别靠人记：check 顺手看一眼"库里有没有没人认领的声明"（只提示，不代改）
          try {
            const orph = findOrphanDeclared(ROOT, db);
            const bad = orph.filter((r) => r.verdict === 'orphan' || r.verdict === 'unbackfilled' || r.verdict === 'moved');
            if (bad.length) {
              const n = (v: string) => bad.filter((r) => r.verdict === v).length;
              process.stdout.write(
                `另：库里 ${bad.length} 条 declared 与代码里的标注对不上（没人认领 ${n('orphan')} · 待回填 ${n('unbackfilled')} · 行漂 ${n('moved')}）→ codemap shell orphans（--apply 处理）\n`,
              );
            }
          } catch {
            /* 对账失败不拖累 check（warn 级） */
          }
          return; // warn 级：核验不改退出码（D32 不阻塞）
        }
        if (sub === 'import') {
          for (const f of files) {
            const rel = path.relative(ROOT, f).replace(/\\/g, '/');
            const r = runBatch(db, 'shell.import', { file: rel }, () => shellImportFile(ROOT, db, svc, f)) as {
              error?: string;
              results: ImportResult[];
            };
            if (r.error) {
              process.stdout.write(`壳入库 · ${rel} · ⚠ ${r.error}\n`);
              continue;
            }
            process.stdout.write(renderShellImport(r.results, rel) + '\n');
          }
          return;
        }
        if (sub === 'sync') {
          for (const f of files) {
            const r = shellSyncFile(ROOT, f);
            process.stdout.write(
              `sync ${path.relative(ROOT, f).replace(/\\/g, '/')} · ${r.hashStaleBefore ? '哈希已刷新' : '哈希已是最新'}${r.versionOldBefore ? ' · 协议已升级' : ''}${r.unknownModels.length ? ` · 框架外模型：${r.unknownModels.join(',')}` : ''}${r.registry ? ` → ${path.relative(ROOT, r.registry).replace(/\\/g, '/')}` : '（没有登记表可刷）'}\n`,
            );
          }
          return;
        }
        if (sub === 'bodies') {
          const u = findUnfilledDeclared(db);
          process.stdout.write(renderUnfilled(u, Number(arg('budget') ?? 3000)) + '\n');
          return;
        }
        if (sub === 'hotspots') {          const rows = findAnnotationHotspots(ROOT, { days: Number(arg('days') ?? 30), limit: Number(arg('limit') ?? 20) });
          process.stdout.write(
            renderHotspots(rows, { days: Number(arg('days') ?? 30), limit: Number(arg('limit') ?? 20) }, Number(arg('budget') ?? 3000)) + '\n',
          );
          return;
        }
        process.stderr.write('子命令：mount|unmount|check|import|sync|list|why|stamp|strip|orphans|hotspots|bodies\n');
        process.exitCode = 1;
        return;
      }
      /**
       * close ＝ **收尾一条命令**（2026-10-27 晚，体感优先）：以前要记 6 条，
       *   现在一次跑完 壳核验 / 约束闸(不跑断言) / 编号预演 / 库↔码对账，只印四行 + 一句 next。
       * **只读**：不写库、不改文件、不改退出码（warn 级）——`--assert` 仍留给显式收尾。
       */
      case 'close': {
        const restC = process.argv.slice(3);
        const flagsC = restC.filter((a) => a.startsWith('--'));
        const posC = restC.filter((a) => !a.startsWith('--'));
        let filesC = posC.map((p) => path.resolve(ROOT, p));
        if (!posC.length || flagsC.includes('--mounted') || flagsC.includes('--all')) {
          filesC = shellRegisteredFiles(ROOT).paths.map((p) => path.join(ROOT, p));
        }
        if (flagsC.includes('--changed')) filesC = shellChangedFiles(ROOT).map((p) => path.join(ROOT, p));
        if (!filesC.length) {
          process.stdout.write('收尾 · 没有被触碰的代码文件（给 --changed / --mounted 或显式文件）\n');
          return;
        }
        const reports = filesC.map((x) => shellCheckFile(ROOT, x));
        const cnt = (st: string) => reports.reduce((s, r) => s + r.annotations.filter((a) => a.status === st).length, 0);
        const okN = cnt('ok');
        const driftN = cnt('drift');
        const otherN = reports.reduce((s, r) => s + r.annotations.length, 0) - okN - driftN;
        const undeclaredN = reports.reduce((s, r) => s + r.undeclaredTotal, 0);
        const rels = [...new Set(filesC.map((x) => path.relative(ROOT, x).replace(/\\/g, '/')))];
        const gate = gateCheck(db, ROOT, rels, { assert: false });
        const st = filesC.map((x) => stampFile(ROOT, db, x, { dryRun: true }));
        const stampN = st.reduce((s, r) => s + r.changes.length, 0);
        const stampSkip = st.reduce((s, r) => s + r.skipped.length, 0);
        const orph = findOrphanDeclared(ROOT, db);
        const o = (k: string) => orph.filter((r) => r.verdict === k).length;
        const clean =
          driftN === 0 &&
          otherN === 0 &&
          gate.reds.length === 0 &&
          stampN === 0 &&
          o('orphan') === 0 &&
          o('unbackfilled') === 0 &&
          o('moved') === 0 &&
          findUnfilledDeclared(db).unfilled.length === 0;
        process.stdout.write(`收尾 · ${rels.length} 文件${flagsC.includes('--changed') ? '（--changed）' : flagsC.includes('--mounted') || flagsC.includes('--all') ? '（--mounted）' : ''}\n`);
        process.stdout.write(`  壳：ok ${okN} · drift ${driftN} · 其他 ${otherN} · 未标注 ${undeclaredN}\n`);
        process.stdout.write(`  闸：进闸 ${gate.entered} · 绿 ${gate.greens} · 红 ${gate.reds.length} · 形态 warn ${gate.warns.length}（未跑断言；显式收尾加 --assert）\n`);
        process.stdout.write(`  编号：待改 ${stampN}（stamp 预演）· 跳过 ${stampSkip}\n`);
        process.stdout.write(`  库↔码：没人认领 ${o('orphan')} · 待回填 ${o('unbackfilled')} · 行漂 ${o('moved')}\n`);
        const unf = findUnfilledDeclared(db);
        process.stdout.write(`  备注：正文待补 ${unf.unfilled.length}/${unf.total} 条（口径＝statement 非空且非占位；清单 shell bodies）\n`);
        process.stdout.write(
          clean
            ? '  ✔ 收口干净（壳/闸/编号/对账四项全过）\n'
            : `  next 红→改回或 supersede｜drift→改代码或标注｜没人认领→shell orphans --apply｜待回填→补 ②｜行漂→shell orphans --apply｜编号→shell stamp\n`,
        );
        return; // warn 级，不改退出码
      }
      case 'verify': {
        const suiteArg = arg('suite') ?? 'all';
        const map: Record<string, string> = {
          smoke: 'test/smoke.mjs',
          mcp: 'test/mcp-smoke.mjs',
          http: 'test/http-smoke.mjs',
          extract: 'test/extract-smoke.mjs',
          constraint: 'test/constraint-smoke.mjs',
          bugfix: 'test/bugfix-smoke.mjs',
          infer: 'test/infer-smoke.mjs',
          usage: 'test/usage-smoke.mjs',
          shell: 'test/shell-smoke.mjs',
          check: 'test/check-smoke.mjs',
          preflight: 'test/preflight-smoke.mjs',
          multi: 'test/multi-client-smoke.mjs',
          eval: 'test/eval-smoke.mjs',
          // v3-b 断言闸：跑 test/asserts/E-*.mjs（生产绿+selftest 红）；**不进 all**——它会写生产库字段
          asserts: 'test/asserts-runner.mjs',
        };
        const suites = suiteArg === 'all' ? Object.keys(map).filter((k) => k !== 'asserts') : [suiteArg];
        const results: Array<{ suite: string; ok: boolean; assertions: number | null; ms: number }> = [];
        runBatch(db, 'verify', { suites }, () => {
          for (const s of suites) {
            const file = map[s];
            if (!file) throw new Error(`未知 suite ${s}（可用：${Object.keys(map).join('/')}/all）`);
            const t0 = Date.now();
            const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', file], {
              cwd: ROOT,
              encoding: 'utf8',
              timeout: 120000,
            });
            const out = `${r.stdout ?? ''}${r.stderr ?? ''}`;
            const m = /(\d+)\s+(?:assertions|条断言|项通过)/.exec(out) ?? /tools\/list\((\d+)\)/.exec(out);
            const assertions = m ? Number(m[1]) : null;
            const ok = r.status === 0;
            const ms = Date.now() - t0;
            const tail = out.trim().split(/\r?\n/).filter(Boolean).slice(-2).join(' | ').slice(0, 160);
            appendEvent(db, 'verify.run', { suite: s, ok, assertions, ms, tail });
            results.push({ suite: s, ok, assertions, ms });
          }
        });
        const okAll = results.every((r) => r.ok);
        process.stdout.write(
          `verify · ${results.length} 套 · ${okAll ? '全绿' : '有失败'}\n` +
            results.map((r) => `  ${r.suite} ${r.ok ? 'ok' : 'FAIL'} · ${r.assertions ?? '?'} 断言 · ${r.ms}ms`).join('\n') +
            '\n',
        );
        if (!okAll) process.exitCode = 2;
        return;
      }
      case 'pulse': {
        process.stdout.write(renderPulse(pulseData(db, ROOT, Number(arg('days') ?? 14)), Number(arg('budget') ?? 700)) + '\n');
        return;
      }
      case 'usage': {
        const sub = process.argv[3] ?? 'report';
        if (sub === 'collect') {
          const sessions = arg('sessions');
          if (!sessions) throw new Error('用法：codemap usage collect --sessions <会话日志目录> [--days 30]');
          const recs = collectUsage(sessions, {
            cwdPrefix: path.dirname(ROOT),
            days: Number(arg('days') ?? 30),
            projectRoot: ROOT,
          });
          const file = writeUsageLedger(ROOT, recs);
          const ns = recs.filter((r) => r.kind === 'session').length;
          const nc = recs.filter((r) => r.kind === 'call').length;
          const ne = recs.filter((r) => r.kind === 'edit').length;
          process.stdout.write(`✔ usage：${ns} 会话 · ${nc} codemap 调用 · ${ne} 编辑 → ${path.relative(ROOT, file)}\n`);
          return;
        }
        const r = reportUsage(db, ROOT, { all: process.argv.includes('--all') });
        if (process.argv.includes('--json')) process.stdout.write(JSON.stringify(r, null, 2) + '\n');
        else process.stdout.write(renderUsageReport(r) + '\n');
        return;
      }
      case 'eval': {
        // C6 机检：只读 docs/ 里的评分表，输出结构化（--json）或文本；与 /api/eval 同一份口径
        const data = capEvalData(ROOT);
        if (process.argv.includes('--json')) process.stdout.write(JSON.stringify(data, null, 2) + '\n');
        else process.stdout.write(renderCapEval(data, Number(arg('budget') ?? 3000)) + '\n');
        if (data.missingFiles.length) process.exitCode = 2;
        return;
      }
      case 'reconcile': {
        process.stdout.write(renderReconcile(reconcileData(db, Number(arg('limit') ?? 8)), Number(arg('budget') ?? 700)) + '\n');
        return;
      }
      case 'brief': {
        const budget = Number(arg('budget') ?? 1200);
        process.stdout.write(renderBrief(briefData(db, ROOT), budget) + '\n');
        return;
      }
      case 'selfcheck': {
        const budget = Number(arg('budget') ?? 800);
        process.stdout.write(renderSelfCheck(selfCheckData(db, ROOT), budget) + '\n');
        return;
      }
      case 'serve': {
        if (process.argv.includes('--mcp')) {
          await startMcpServer(ROOT);
          return;
        }
        throw new Error('M0 只支持：codemap serve --mcp');
      }
      default:
        throw new Error(
          `未知命令 ${cmd}（可用：init/status/get/search/scope/extract/brief/preflight/constraint-search/impact/chains/constraints(check|supersede|restate)/bugfix/infer/close/feed/roadmap/pulse/usage/verify/eval/reconcile/selfcheck/where/project/ego/merge/ungroup/maintain/demo/ui/serve --mcp）`,
        );
    }
  } finally {
    if (cmd !== 'serve') db.close();
  }
}

function parseMergeArgs(argv: string[]): {
  sources: number[];
  name?: string;
  type?: string;
  note?: string;
  mode?: 'group' | 'absorb';
} {
  const sources: number[] = [];
  let name: string | undefined;
  let type: string | undefined;
  let note: string | undefined;
  let mode: 'group' | 'absorb' | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--name') name = argv[++i];
    else if (a === '--type') type = argv[++i];
    else if (a === '--note') note = argv[++i];
    else if (a === '--mode') {
      const m = argv[++i];
      if (m === 'group' || m === 'absorb') mode = m;
    } else {
      for (const part of a.split(',')) {
        const m = /^(?:E-?)?(\d+)$/i.exec(part.trim());
        if (m) sources.push(Number(m[1]));
      }
    }
  }
  return { sources, name, type, note, mode };
}

function demo(db: ReturnType<typeof openDb>, svc: ElementService): void {
  const a = svc.upsert({
    type: 'agent',
    name: 'example-agent',
    summary: '示例：一个独立执行小任务的子 agent（演示种子数据，可随意删改）。',
    body: '## 用途\n- 演示元素登记：agent 作为一类元素入库\n- 不代表任何真实组件',
    authorKind: 'agent',
    author: 'agent',
    fields: {
      model: { value: 'example-model', evidence: [{ kind: 'text', note: '示例模型名' }] },
      context: { value: '128k tokens', inferred: true },
    },
  });
  if (!a.ok) throw new Error(JSON.stringify(a));

  const b = svc.upsert({
    type: 'mcp_server',
    name: 'example-mcp-server',
    summary: '示例：一个以 stdio 接入的 MCP 服务（演示种子数据，可随意删改）。',
    authorKind: 'agent',
    author: 'agent',
    fields: {
      transport: { value: 'stdio', evidence: [{ kind: 'text', note: '示例传输方式' }] },
      tools: { value: ['example_tool_a', 'example_tool_b'], inferred: true },
    },
  });
  if (!b.ok) throw new Error(JSON.stringify(b));

  // 人改写一个字段：从 ai_draft 变成 human_edit（留历史）
  const eidB = b.data.eid;
  svc.upsert({
    eid: eidB,
    authorKind: 'human',
    author: 'user',
    fields: {
      transport: {
        value: 'stdio（shell=false 时必须给可执行文件绝对路径）',
        evidence: [{ kind: 'text', note: '人工订正后的传输说明' }],
      },
    },
  });

  const c = svc.upsert({
    type: 'doc',
    name: 'example-design.md',
    summary: '示例：一份设计文档元素（演示种子数据，可随意删改）。',
    authorKind: 'human',
    author: 'user',
    fields: {
      path: { value: 'docs/example-design.md' },
      pointer: { value: '§1 概述' },
    },
  });
  if (!c.ok) throw new Error(JSON.stringify(c));

  // 示例裁剪：把 agent 的 context 字段设为"不关注"（显示层属性，不是删除）
  db.prepare(
    'INSERT OR REPLACE INTO element_curation (eid, key, attention, note, at, by) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(a.data.eid, 'context', 'muted', '示例：标记为不关注', nowIso(), 'user');

  appendEvent(db, 'demo.seeded', { eids: [a.data.eid, b.data.eid, c.data.eid] });
  process.stdout.write(
    JSON.stringify(
      {
        seeded: [
          { eid: a.data.eid, type: 'agent', name: a.data.name },
          { eid: b.data.eid, type: 'mcp_server', name: b.data.name },
          { eid: c.data.eid, type: 'doc', name: c.data.name },
        ],
        hint: '试试：codemap get E-1 / codemap search example',
      },
      null,
      2,
    ) + '\n',
  );
}

main().catch((err: unknown) => {
  process.stderr.write(`[codemap] ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
