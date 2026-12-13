// codemap-shell v1 · models:auto · framework:161066a
/** MCP 服务器（M0.5：4 个核心工具 + 紧凑渲染 + 会话去重）。可恢复错误一律 success-shaped，不设 isError。 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { ElementService, type ElementCard, type Result } from '../core/elements.js';
import { openDb, runBatch, setWriteActor } from '../store/db.js';
import type { SqliteDatabase } from '../store/sqlite.js';
import {
  renderBrief,
  renderCard,
  renderChangeFeed,
  renderChangeRecord,
  renderConstraintDeclare,
  renderConstraintVerify,
  renderBugfixRecord,
  renderInfer,
  renderConstraints,
  renderFieldConfirm,
  renderImpact,
  renderInbox,
  renderOverview,
  renderPulse,
  renderReconcile,
  renderRelation,
  renderRoadmap,
  renderSearch,
  renderSelfCheck,
  renderState,
  renderThreadPost,
  renderVerify,
  renderView,
  renderWhere,
  renderPreflight,
  renderCuration,
} from './render.js';
import { overviewData, stateData } from '../core/overview.js';
import { briefData } from '../core/brief.js';
import { selfCheckData } from '../core/selfcheck.js';
import { codeMapData } from '../core/where.js';
import { impactData } from '../core/impact.js';
import { chainsOf, renderChains } from '../core/chainview.js';
import { changeFeed } from '../core/feed.js';
import { roadmapData } from '../core/roadmap.js';
import { constraintsData, constraintSearchData } from '../core/constraints.js';
import { preflightData } from '../core/preflight.js';
import { declareConstraint, verifyDeclared, restateDeclaredConstraint } from '../core/declared.js';
import { gateCheck, renderGate } from '../core/check.js';
import { shellCheckFile, renderShellCheck, shellWhy, renderShellWhy, shellWhyEid, renderShellWhyEid } from '../core/shell.js';
import nodePath from 'node:path';
import { recordBugfix } from '../core/bugfix.js';
import { inferConstraints } from '../core/infer.js';
import { verifyData } from '../core/verify.js';
import { pulseData } from '../core/pulse.js';
import { reconcileData } from '../core/reconcile.js';
import { changeRecord, fieldConfirm, inboxData, relationCreate, setRelationStatus, threadPost, curationSet } from '../core/collab.js';
import { currentView } from '../core/view.js';
import { semanticSearch } from '../core/semantic.js';
import { INSTRUCTIONS } from './instructions.js';
import { defaultBudgetFor } from '../core/budget.js';
import { BudgetLedger } from './ledger.js';

/**
 * 工具面分层（照 dsh-codegraph 的 CORE_TOOLS 白名单思路）：
 * core ＝ 恒常 6 个（brief · state · preflight · get · search · constraint_check），其余只在 CODEMAP_SURFACE=full 时暴露。
 * 2026-10-23（E-2476）：默认翻成 core（工具已 17 个 > 12）；本机 profile 显式设 full 保住全量。
 * 2026-10-26（P1′）：4 → 6。**这一步不是"多给两个工具"，是补一个真洞**：
 * 旧 core 面把 code_map/impact/chains/constraints 全藏了（v2 §3 自记过"换一个部署/新会话，AI 的工具列表里根本没有它们"），
 * 于是 preflight 做出来也送不到新会话面前。6 个覆盖「开工 → 改前 → 改后」闭环：
 * preflight 是改前入口，constraint_check 是改后核验，缺一个闭环就断在中间。
 */
const SURFACE = (process.env.CODEMAP_SURFACE ?? 'core').trim().toLowerCase();
const CORE_TOOLS = new Set(['project_brief', 'project_state', 'preflight', 'element_get', 'element_search', 'constraint_check']);
const exposed = (name: string): boolean => SURFACE !== 'core' || CORE_TOOLS.has(name);

function fail(reason: string, hint: string): { content: Array<{ type: 'text'; text: string }> } {
  return { content: [{ type: 'text', text: `⚠️ 未完成（${reason}）：${hint}` }] };
}

function ok(text: string): { content: Array<{ type: 'text'; text: string }> } {
  return { content: [{ type: 'text', text }] };
}

function cardVersion(card: ElementCard): string {
  const maxV = card.fields.reduce((m, f) => Math.max(m, f.version), 0);
  return `${card.updatedAt}|${maxV}|${card.fields.length}`;
}

export function createServer(projectRoot: string): { server: McpServer; close: () => void } {
  const db = openDb(projectRoot);
  const svc = new ElementService(db);
  // 会话去重：同一元素同一 include、且版本没变 → 只回一句"未变"
  const seen = new Map<string, { v: string; head: string }>();

  // E-2471/E-2472：按规模分档的默认预算 + 进程内账本（重启即清零；多会话共享进程时合并计数）
  const boot = defaultBudgetFor(db);
  const ledger = new BudgetLedger(boot.budget * 6);
  /** 未显式给 budget 时：按档位默认 × 当前降档系数（账单越深，默认越小） */
  const pick = (requested: number | undefined, base: number): number =>
    requested ?? Math.max(200, Math.round(base * ledger.factor()));
  /** 所有工具返回统一走这里：记账 → 60% 起在尾部追加一行提示 */
  const emit = (text: string): { content: Array<{ type: 'text'; text: string }> } => {
    ledger.charge(text.length);
    const note = ledger.note();
    return ok(note ? `${text}\n${note}` : text);
  };

  const server = new McpServer({ name: 'codemap', version: '0.0.2' }, { instructions: INSTRUCTIONS });

  /**
   * 多客户端（D35）：同一进程可能被多个会话共用，去重与预算若不分客户端，
   * 第二个 agent 会收到"↩ 未变，同上"却从没见过正文。这里按 initialize 的
   * clientInfo.name 分区；`CODEMAP_DEDUPE=off` 可整关（多会话共进程的宿主用）。
   */
  const DEDUPE = (process.env.CODEMAP_DEDUPE ?? 'on').trim().toLowerCase() !== 'off';
  const clientTag = (): string => {
    try {
      const v = server.server.getClientVersion?.();
      return (v?.name ?? '').trim() || 'unknown';
    } catch {
      return 'unknown';
    }
  };
  const dedupeKey = (eid: number, includeBody: boolean): string => `${clientTag()}|${eid}|${includeBody}`;

  const refSchema = z.union([z.number().int(), z.string()]).describe('E-号（12 或 "E-12"）或 ref（type:slug）');

  if (exposed('element_overview'))
    server.registerTool(
      'element_overview',
    {
      title: '鸟瞰（先调这个）',
      description: '一次调用建立地图：元素/字段总量、类型分布、最近变更、待对齐项、边来源统计。之后再用 element_get/ego 下钻。',
      inputSchema: { budget: z.number().int().min(800).max(30000).optional() },
    },
    async (args) => emit(renderOverview(overviewData(db, projectRoot), pick(args.budget, boot.budget))),
  );

  if (exposed('project_state'))
    server.registerTool(
      'project_state',
    {
      title: '项目状态摘要（AI 快速掌握全局）',
      description:
        '【A3】一次调用给 AI 一份紧凑状态：元素/字段/边计数、done/partial/missing、未实现/部分名单、最近字段变更、约束分级计数（L1/L2/推断/声明）、最近事故。带 since（上次 cursor）只取增量，无变化回"未变"。人看 2D 图、AI 看这份——别把整张图 JSON 塞进对话。',
      inputSchema: {
        since: z.number().int().min(0).optional().describe('上次返回的 cursor；只取这之后的字段变更'),
        budget: z.number().int().min(300).max(8000).optional(),
      },
    },
    async (args) => emit(renderState(stateData(db, projectRoot, args.since ?? 0), pick(args.budget, 1000))),
  );

  if (exposed('element_get'))
    server.registerTool(
      'element_get',
    {
      title: '查看元素',
      description: '【B2】按 E-号/ref/别名取元素卡（紧凑文本）：字段值+状态+来源徽章、裁剪、关系、历史；约束段先出 L1 事故、再出 L2 建议。同一内容重复取会省略。',
      inputSchema: {
        eid: refSchema.optional(),
        ref: z.string().optional(),
        include: z.array(z.enum(['fields', 'body', 'relations', 'history', 'curation'])).optional(),
        budget: z.number().int().min(500).max(30000).optional(),
      },
    },
    async (args) => {
      const key = args.eid ?? args.ref;
      if (key == null) return fail('missing_ref', '给 eid（12/"E-12"）或 ref（如 mcp:example-mcp-server）。');
      const includeBody = args.include ? args.include.includes('body') : true;
      const r = svc.get(key, includeBody);
      if (!r.ok) return fail(r.reason, r.hint);
      const budget = pick(args.budget, boot.budget);
      const v = cardVersion(r.data);
      const dkey = dedupeKey(r.data.eid, includeBody);
      const prev = DEDUPE ? seen.get(dkey) : undefined;
      if (prev && prev.v === v) {
        return emit(`↩ E-${r.data.eid} 未变（${prev.head}），同上，省略正文。\n[budget 40/${budget}]`);
      }
      const text = renderCard(r.data, budget);
      if (DEDUPE) seen.set(dkey, { v, head: `v${v.split('|')[1]}` });
      return emit(text);
    },
  );

  if (exposed('element_ego'))
    server.registerTool(
      'element_ego',
    {
      title: '邻域（L2）',
      description: '以某元素为中心取 1–2 跳子图：节点清单＋边（标 auto/manual）。问"它和周围什么关系"时用。',
      inputSchema: {
        eid: refSchema,
        hops: z.number().int().min(1).max(2).optional(),
        budget: z.number().int().min(500).max(30000).optional(),
      },
    },
    async (args) => {
      const key = typeof args.eid === 'number' ? args.eid : /^(?:E-?)?(\d+)$/i.exec(String(args.eid).trim())?.[1];
      let eid = key == null ? NaN : Number(key);
      if (!Number.isFinite(eid) && typeof args.eid === 'string') {
        // 也接受 ref（如 module:src/mcp）
        const rr = svc.get(args.eid, false);
        // @ctl M04 E-9457 守卫-使用 · codemap shell why E-9457 @ctl-end
        if (!rr.ok) return fail(rr.reason, rr.hint);
        eid = rr.data.eid;
      }
      if (!Number.isFinite(eid)) return fail('missing_ref', '给 E-号（如 "E-3"）或 ref（如 module:src/mcp）。');
      const r = svc.ego(eid, args.hops ?? 1);
      if (!r.ok) return fail(r.reason, r.hint);
      const budget = pick(args.budget, boot.budget);
      const lines = [`ego E-${r.data.root} · nodes=${r.data.nodes.length} edges=${r.data.edges.length}`];
      for (const n of r.data.nodes) {
        if (n.eid === r.data.root) continue;
        lines.push(`  node E-${n.eid} ${n.type} ${n.name} [${n.state}]`);
      }
      for (const e of r.data.edges) {
        lines.push(`  edge E-${e.src} -${e.kind}${e.provenance === 'manual' ? '(manual)' : ''}-> E-${e.dst}`);
      }
      let text = '';
      for (const line of lines) {
        if (text.length + line.length + 1 > budget) {
          text += '\n…(ego 截断：减 hops 或加 budget)';
          break;
        }
        text += (text ? '\n' : '') + line;
      }
      return emit(text + `\n[budget ${Math.min(text.length, budget)}/${budget}]`);
    },
  );

  if (exposed('element_search'))
    server.registerTool(
      'element_search',
    {
      title: '搜索元素',
      description:
        '按名字/编号/摘要/别名模糊搜索，并带**语义腿**（中文 2-gram：词法命中不足时补概念句/表名）；可加 type/state/tier 过滤。tier=bugfix|auto|infer|declared 只查对应等级的代码约束。',
      inputSchema: {
        query: z.string().min(1),
        type: z.string().optional(),
        state: z.enum(['draft', 'active', 'offline', 'missing', 'dead']).optional(),
        tier: z.enum(['bugfix', 'auto', 'infer', 'declared']).optional().describe('约束等级过滤（只对 constraint 有意义）'),
        limit: z.number().int().min(1).max(50).optional(),
      },
    },
    async (args) => {
      const limit = args.limit ?? 10;
      const r = svc.search(args.query, { type: args.type, state: args.state, tier: args.tier, limit });
      if (!r.ok) return fail(r.reason, r.hint);
      const data = r.data;
      // 语义腿（E-2473）：词法命中不足时补中文概念句/表名的命中；tier 过滤时不做语义补（避免绕过等级）
      if (!args.tier && data.length < Math.min(limit, 6)) {
        const seen = new Set(data.map((d) => d.eid));
        for (const h of semanticSearch(db, args.query, { limit: limit - data.length, exclude: seen })) {
          const c = svc.get(h.eid, false);
          if (!c.ok) continue;
          if (args.type && c.data.type !== args.type) continue;
          if (args.state && c.data.state !== args.state) continue;
          data.push({
            eid: c.data.eid,
            ref: c.data.ref,
            type: c.data.type,
            name: c.data.name,
            summary: c.data.summary,
            state: c.data.state,
            updatedAt: c.data.updatedAt,
          });
        }
      }
      return emit(renderSearch(data, pick(undefined, boot.budget)));
    },
  );

  if (exposed('element_upsert'))
    server.registerTool(
      'element_upsert',
    {
      title: '新建/更新元素（AI 面）',
      description: '新建元素或写字段。AI 写的字段自动记 ai_draft、origin=ai；不能写 aligned（人确认）。带 expected_version 可做乐观锁。',
      inputSchema: {
        eid: z.number().int().optional(),
        ref: z.string().optional(),
        type: z.string().optional(),
        name: z.string().optional(),
        summary: z.string().optional(),
        body: z.string().optional(),
        fields: z.record(z.string(), z.unknown()).optional().describe('key → 值，或 {value,evidence,inferred,state}'),
        aliases: z.array(z.string()).optional(),
        expected_version: z.number().int().optional(),
        author: z.string().optional(),
      },
    },
    async (args) => {
      const r: Result<ElementCard> = runBatch(db, 'mcp', { tool: 'element_upsert', eid: args.eid ?? null }, () =>
        svc.upsert({
          eid: args.eid,
          ref: args.ref,
          type: args.type,
          name: args.name,
          summary: args.summary,
          body: args.body,
          fields: args.fields as Record<string, unknown> | undefined,
          aliases: args.aliases,
          expectedVersion: args.expected_version,
          author: args.author ?? 'agent',
          authorKind: 'agent',
        }),
      );
      if (!r.ok) return fail(r.reason, r.hint);
      seen.delete(dedupeKey(r.data.eid, true));
      seen.delete(dedupeKey(r.data.eid, false));
      return emit(renderCard(r.data, pick(undefined, 2000)));
    },
  );

  if (exposed('project_brief'))
    server.registerTool(
      'project_brief',
      {
        title: '开工四件套（先调这个）',
        description:
          '【A2 开工第一调用】一次给：怎么跑（build/test/ui/mcp、端口、node）、目录骨架与入口、scope 与项目清单、红线、热文件、健康提示、最近提交/抽取、约束分级计数。问"做到哪"再用 project_state。默认 ≤1200 字。',
        inputSchema: { budget: z.number().int().min(600).max(4000).optional() },
      },
      async (args) => emit(renderBrief(briefData(db, projectRoot), pick(args.budget, 1200))),
    );

  if (exposed('self_check'))
    server.registerTool(
      'self_check',
      {
        title: '自身健康（这份数据能不能信）',
        description:
          '构建新鲜度（dist 是否落后 src）、本进程 pid/uptime、库大小与元素计数、历史同值比例、悬空边、stale 字段、schema 版本、按规模分档的默认预算、会话累计用量。改完代码先看它。',
        inputSchema: { budget: z.number().int().min(300).max(2000).optional() },
      },
      async (args) => {
        const text = renderSelfCheck(selfCheckData(db, projectRoot), pick(args.budget, 800));
        return emit(`${text}\n${ledger.line()}`);
      },
    );

  if (exposed('code_map'))
    server.registerTool(
      'code_map',
      {
        title: '任务 → 落点（改哪个文件）',
        description:
          '【B1 改前落点】给任务词（标识符/模块名/文件名/中文概念句）或 E-号，返回 ≤5 个候选文件：项目相对路径 + 符号:行号 + 所属模块 + 为什么相关；第一条带绝对路径。**候选上如果带 L1 事故，先读再改**。词法不足自动补语义命中（why 标「语义」）；不联网、不调模型。',
        inputSchema: {
          query: z.string().min(1).optional().describe('任务词：标识符、模块名、文件名（中英文都行，中文靠元素描述带出）'),
          eid: refSchema.optional().describe('也可以直接给代码符号的 E-号'),
          project: z.string().optional().describe('只查这个项目（projects.name），如 dsh-CodeMap-MCP'),
          limit: z.number().int().min(1).max(10).optional(),
          budget: z.number().int().min(400).max(4000).optional(),
        },
      },
      async (args) => {
        if (!args.query && args.eid == null) return fail('missing_query', '给 query（任务词）或 eid（代码符号的 E-号）。');
        const eid = args.eid == null ? undefined : Number(String(args.eid).replace(/^E-?/i, ''));
        if (args.eid != null && !Number.isFinite(eid)) return fail('bad_eid', 'eid 要 E-号（如 "E-142"）。');
        return emit(
          renderWhere(
            codeMapData(db, args.query ?? '', { project: args.project, limit: args.limit ?? 5, eid }),
            pick(args.budget, 900),
          ),
        );
      },
    );

  /**
   * preflight（P1′ 单入口）：唯一"改前一次拿全"的入口。
   * 它存在的理由不是"再一个工具"，是实测——200 条编辑里 108 次"调了但调的不是这段"、准确 0 次。
   * AI 只需要记住一个动作，其余按卡里的 next 下钻；工具数量不再膨胀。
   */
  if (exposed('preflight'))
    server.registerTool(
      'preflight',
      {
        title: '改前一张卡（要动代码先调这个）',
        description:
          '【B0 改前落点＋该守什么·单入口】给"我要改的符号/E-号/任务词"，一次给全：落在哪个文件:行 → **必看/该看/可选/未登记 分级**（L1 事故、zone 写者、写路径上的 VERSION/IDEMPOTENT、契约提供方、形态已变）→ 影响面与链终点 → 改后怎么核验（可直接跑的命令）→ 本文件 @ctl 现场送达情况。纯确定性、不调模型；必看条不被条数上限截掉；单卡 ≤8K。**不要用**它代替读源码——它是"改前该看哪几条"，不是实现细节。改完走 constraint_check。',
        inputSchema: {
          query: z.string().min(1).optional().describe('要改的符号名/文件名/任务词（中英文都行）'),
          eid: refSchema.optional().describe('已经知道是哪个代码符号时直接给 E-号'),
          project: z.string().optional().describe('只在这个项目里解析落点（projects.name）'),
          intent: z
            .enum(['behavior', 'ui', 'data', 'rename', 'test'])
            .optional()
            .describe('只做同级内部排序加权（behavior 偏 zone/L1；ui 偏 M01/M02/M03/M16；data 偏 M10/VERSION；rename 偏契约；test 偏断言级），不改变"有没有"'),
          optional: z.boolean().optional().describe('展开可选级（默认折成计数）'),
          all: z.boolean().optional().describe('展开全部必看/该看（默认全文行封顶 3 条，其余降为紧凑行／计数）'),
          budget: z.number().int().min(600).max(8000).optional(),
        },
      },
      async (args) => {
        if (!args.query && args.eid == null) return fail('missing_query', '给 query（要改的符号/任务词）或 eid（代码符号 E-号）。');
        const eid = args.eid == null ? undefined : Number(String(args.eid).replace(/^E-?/i, ''));
        if (args.eid != null && !Number.isFinite(eid)) return fail('bad_eid', 'eid 要 E-号（如 "E-142"）。');
        const d = preflightData(db, {
          query: args.query,
          eid: Number.isFinite(eid) ? eid : undefined,
          project: args.project,
          intent: args.intent,
        });
        return emit(renderPreflight(d, pick(args.budget, 2200), { optional: !!args.optional, all: !!args.all }));
      },
    );

  if (exposed('impact'))
    server.registerTool(
      'impact',
      {
        title: '影响面（谁依赖它）',
        description:
          '【B3 改前看依赖】反向 1–2 跳：谁 in-边指向这个元素（只算依赖方），并给受影响文件/测试；受影响元素身上的"别处规则"L1 先出。strict=1 只走机器边（D18）。',
        inputSchema: {
          eid: refSchema.describe('E-号 / ref / 唯一符号名（直接给 "freezeLayout" 也行）'),
          depth: z.number().int().min(1).max(2).optional(),
          strict: z.boolean().optional(),
          limit: z.number().int().min(4).max(40).optional(),
          budget: z.number().int().min(400).max(4000).optional(),
        },
      },
      async (args) => {
        const eid = resolveTarget(args.eid);
        if (eid == null) return fail('bad_eid', 'eid 要 E-号 / ref / 唯一符号名（"E-142"、"web2d/index.html#freezeLayout"、"freezeLayout"）；同名多义时请给 E 号。');
        const d = impactData(db, eid, { depth: (args.depth ?? 2) as 1 | 2, strict: args.strict, limit: args.limit });
        if (!d) return fail('not_found', `没有 E-${eid}。先 element_search 找编号。`);
        return emit(renderImpact(d, pick(args.budget, 800)));
      },
    );

  if (exposed('chains'))
    server.registerTool(
      'chains',
      {
        title: '改动会通到哪些终点（链模型）',
        description:
          '【B4 改前看路径】代码的逻辑链条有终点（写库／写 localStorage／改共享状态／改 DOM／写输出），到终点即结束。链＝**路径**不是可达集：改某个符号前问它落在哪几条链上，得到「我 → … → 终点」这条具体路径（同终点其他分支只报个数），路径上别人写的注释（理由）、约束门（L1/L2）与互斥组一并带出。二级属性可聚焦：focus=值名（变量／表／存储键／DOM 属性）。链与注释是确定事实（EXTRACTED），"它与你要改的东西有关"是提示（INFERRED）：只列范围，不替你决定。与 impact 互补：impact 答"谁依赖我"，chains 答"我会通到哪里"。只供 AI 用，不上图。',
        inputSchema: {
          eid: refSchema.describe('E-号 / ref / 唯一符号名（直接给 "freezeLayout" 也行，不必先落号）'),
          max: z.number().int().min(1).max(20).optional(),
          focus: z
            .string()
            .max(60)
            .optional()
            .describe('二级寻址：只保留碰这个值的路径（变量名/表名/存储键/DOM 属性），如 POS、MOVE_MODE、relations'),
          all: z.boolean().optional().describe('无货链与焦点外的也给出，供人工复核'),
          budget: z.number().int().min(400).max(4000).optional(),
        },
      },
      async (args) => {
        const eid = resolveTarget(args.eid);
        if (eid == null) return fail('bad_eid', 'eid 要 E-号 / ref / 唯一符号名（如 "E-2286"、"freezeLayout"）；同名多义时请给 E 号。');
        const self = db
          .prepare('SELECT eid, name FROM elements WHERE eid = ? AND deleted_at IS NULL')
          .get(eid) as { eid: number; name: string } | undefined;
        if (!self) return fail('not_found', `没有 E-${eid}。先 code_map(任务词) 或 element_search 找编号。`);
        return emit(
          renderChains(self, chainsOf(db, eid, args.max ?? 6, !!args.all, args.focus ?? ''), pick(args.budget, 1400)),
        );
      },
    );

  if (exposed('change_feed'))
    server.registerTool(
      'change_feed',
      {
        title: '最近变更（按批次）',
        description:
          '一次抽取/一次 UI 编辑/一次 MCP 写入＝一批；返回批次摘要（谁、什么时候、改了多少），带 since 游标增量，无变化回"未变"。不要再用字段级 diff 判断"最近发生了什么"。',
        inputSchema: {
          since: z.number().int().min(0).optional().describe('上次返回的 cursor'),
          limit: z.number().int().min(1).max(30).optional(),
          budget: z.number().int().min(300).max(4000).optional(),
        },
      },
      async (args) => emit(renderChangeFeed(changeFeed(db, args.since ?? 0, args.limit ?? 8), pick(args.budget, 700))),
    );

  if (exposed('roadmap'))
    server.registerTool(
      'roadmap',
      {
        title: '下一步该做哪块',
        description:
          '按 layer（设计/AI支撑/…）给 done/partial/missing，列出无阻塞的候选（按层优先）与被 depends_on 卡住的项目。回答"下一块做什么"。',
        inputSchema: {
          limit: z.number().int().min(1).max(8).optional(),
          budget: z.number().int().min(300).max(4000).optional(),
        },
      },
      async (args) => emit(renderRoadmap(roadmapData(db, args.limit ?? 3), pick(args.budget, 700))),
    );

  if (exposed('constraints'))
    server.registerTool(
      'constraints',
      {
        title: '决策与坑清单（D/K）',
        description:
          '【B5 只查规则】默认从 D1–D29 决策与 22 条已知坑里按词检索。**代码约束（L1/L2/推断/声明）请用 constraint_search**——本工具的 tier 参数为兼容保留，但两种东西一个名字是 C4 扣分项，别再往这里传 tier。只给条目与通则，不改判断。改代码前用。',
        inputSchema: {
          query: z.string().optional().describe('关键词，如 "软删"、"多客户端"、"残影"'),
          eid: refSchema.optional().describe('按元素查它相关的约束（用它自己的名字做词）'),
          kind: z.string().optional().describe('策略模式：decision|pitfall；代码模式：FRAME|ORDER|…'),
          tier: z.enum(['bugfix', 'auto', 'infer', 'declared']).optional().describe('查代码约束的等级；省略查 D/K 决策'),
          limit: z.number().int().min(1).max(15).optional(),
          budget: z.number().int().min(300).max(4000).optional(),
        },
      },
      async (args) => {
        const eid = args.eid == null ? undefined : Number(String(args.eid).replace(/^E-?/i, ''));
        return emit(
          renderConstraints(
            constraintsData(db, { query: args.query, eid: Number.isFinite(eid) ? eid : undefined, kind: args.kind, tier: args.tier, limit: args.limit }),
            pick(args.budget, 900),
          ),
        );
      },
    );

  /**
   * constraint_search（P1′ 拆名）：名字即能力——**只查代码约束**，跨 L1／L2／推断／声明四个等级。
   * 与 `constraints`（决策/坑 D/K）分家，是为了消掉"同一个名字两种东西"这个 C4 扣分项。
   */
  if (exposed('constraint_search'))
    server.registerTool(
      'constraint_search',
      {
        title: '查代码约束（L1/L2/推断/声明）',
        description:
          '【B5 只查代码约束】按词/E-号/kind 检索挂在**代码符号**上的约束（L1 事故·L2 自动·推断候选·人声明），L1 永远先出，默认跨全部等级（tier 可收窄）。与 preflight 的分工：preflight＝"我要改这个点，该看哪几条"（已按现场分级）；本工具＝"这条规则在哪出现过／有没有这种 kind"（清单，不分级）。改代码前若已知落点，优先 preflight。',
        inputSchema: {
          query: z.string().optional().describe('关键词，如 "残影"、"sort→slice"、"mtime"'),
          eid: refSchema.optional().describe('查某个代码符号身上的约束（用它自己的名字做词）'),
          kind: z.string().optional().describe('FRAME|PRIORITY|GESTURE|STATE|ORDER|BOUND|GUARD|VERSION|IDEMPOTENT|POLICY'),
          tier: z.enum(['all', 'bugfix', 'auto', 'infer', 'declared']).optional().describe('等级，缺省 all'),
          limit: z.number().int().min(1).max(20).optional(),
          budget: z.number().int().min(300).max(4000).optional(),
        },
      },
      async (args) => {
        if (!args.query && args.eid == null && !args.kind) return fail('missing_args', '至少给 query、eid 或 kind 之一。');
        const eid = args.eid == null ? undefined : Number(String(args.eid).replace(/^E-?/i, ''));
        return emit(
          renderConstraints(
            constraintSearchData(db, {
              query: args.query,
              eid: Number.isFinite(eid) ? eid : undefined,
              kind: args.kind,
              tier: args.tier,
              limit: args.limit,
            }),
            pick(args.budget, 900),
          ),
        );
      },
    );

  // P6：AI 声明约束 → 核验抽取是否认出（反向校准，不是正向挖矿）
  const resolveTarget = (ref: unknown): number | null => {
    if (ref == null) return null;
    const k = typeof ref === 'number' ? ref : /^(?:E-?)?(\d+)$/i.exec(String(ref).trim())?.[1];
    const n = k == null ? NaN : Number(k);
    if (Number.isFinite(n)) return n;
    if (typeof ref === 'string') {
      const rr = svc.get(ref, false);
      if (rr.ok) return rr.data.eid;
      /**
       * 符号名兜底（C4 十任务实测出来的缺口，2026-10-26）：问「freezeLayout 这点通到哪些终点」时
       * chains 只收 E-号/ref，符号名直接被拒——模型只好先 code_map 落成 E 号再问一遍，多花一次调用。
       * 这不是模型选错，是接口缺口。只在**唯一命中**时认（多义不猜，仍要求给 E 号）。
       */
      const rows = db
        .prepare(
          "SELECT eid FROM elements WHERE name = ? AND type = 'code_symbol' AND deleted_at IS NULL ORDER BY eid LIMIT 2",
        )
        .all(String(ref).trim()) as Array<{ eid: number }>;
      if (rows.length === 1) return rows[0]!.eid;
    }
    return null;
  };

  if (exposed('constraint_declare'))
    server.registerTool(
      'constraint_declare',
      {
        title: '声明一条约束（写）',
        description:
          '【C2】把"你刚在该符号上立的新规则"写进库（ORDER/BOUND/GUARD/VERSION/IDEMPOTENT/POLICY）。用于没有历史 bug 的新约束；真实修过的 bug 走 bugfix_record（L1）。写完用 constraint_verify 看抽取认没认出来；没认出来就补代码或改注释措辞。**改已有规矩的正文用 restate（E 号不变）**——别对同一条规矩再 declare 一次，那会新建一条新 E 号，代码里注释的 ② 就指错了。',
        inputSchema: {
          eid: refSchema.optional().describe('目标代码符号（E-号或 ref）；给了 restate 时可省'),
          kind: z.enum(['ORDER', 'BOUND', 'GUARD', 'VERSION', 'IDEMPOTENT', 'POLICY']).optional(),
          statement: z.string().min(4).describe('约束原文，尽量贴代码/注释里的说法（核验按措辞比对）'),
          author: z.enum(['agent', 'human']).optional(),
          restate: refSchema.optional().describe('要改正文的那条 declared 约束（E-号）：给了它＝原地改正文、**E 号不变**；不给＝按符号声明新规矩'),
        },
      },
      async (args) => {
        if (args.restate != null) {
          const target = resolveTarget(args.restate);
          if (target == null) return fail('missing_ref', 'restate 要给约束自己的 E-号（如 "E-9170"），不是符号的。');
          const r = restateDeclaredConstraint(svc, db, target, args.statement);
          return emit(`${r.ok ? '✔' : '⚠'} ${r.hint}`);
        }
        if (args.eid == null) return fail('missing_ref', '给代码符号的 E-号（如 "E-123"）或 ref；改已有规矩的正文请用 restate。');
        const eid = resolveTarget(args.eid);
        if (eid == null) return fail('missing_ref', '给代码符号的 E-号（如 "E-123"）或 ref。');
        if (!args.kind) return fail('missing_kind', '声明新规矩要给 kind（ORDER/BOUND/GUARD/VERSION/IDEMPOTENT/POLICY）。');
        const sym = db.prepare('SELECT name FROM elements WHERE eid = ?').get(eid) as { name: string } | undefined;
        const r = declareConstraint(svc, db, { eid, kind: args.kind, statement: args.statement, author: args.author });
        if (!r) return fail('declare_failed', '目标元素不存在，或写库被状态机拒绝。');
        return emit(renderConstraintDeclare(r, eid, sym?.name ?? `E-${eid}`));
      },
    );

  if (exposed('constraint_verify'))
    server.registerTool(
      'constraint_verify',
      {
        title: '核验声明 vs 抽取（只读）',
        description:
          '【C2 收口】拿该符号上的**声明**去比**抽取结果**：ok（认出了）/ drift（认成别的说法）/ missing（没认出），并列出抽取到但没声明的约束。写完代码/注释后调它；L1 事故不参与 undeclared。',
        inputSchema: {
          eid: refSchema.describe('代码符号（E-号或 ref）'),
          budget: z.number().int().min(300).max(4000).optional(),
        },
      },
      async (args) => {
        const eid = resolveTarget(args.eid);
        if (eid == null) return fail('missing_ref', '给代码符号的 E-号（如 "E-123"）或 ref。');
        const rep = verifyDeclared(db, eid);
        if (!rep) return fail('not_found', '元素不存在或已删除。');
        return emit(renderConstraintVerify(rep, pick(args.budget, 900)));
      },
    );

  // v3 外壳（2026-10-26）：@ctl 标注 vs 代码形态的只读核验；入库走 CLI `codemap shell import`
  if (exposed('shell_report'))
    server.registerTool(
      'shell_report',
      {
        title: '壳核验：标注↔代码形态（只读）',
        description:
          '【C1 申报】对**已纳管**（登记在项目根 codemap.shell.json 里）的文件解析 `@ctl <Mxx> <E号> <行角色> · <命令> @ctl-end` 标注行并与代码形态核验：ok / drift（对端不齐、形态特征消失、缺结束标记）/ undeclared（结构事实无标注，只列不代写）。只读；确认后走 CLI `codemap shell import` 入库（candidate）。写作中不必调它——收尾调一次。',
        inputSchema: {
          files: z.array(z.string()).max(20).describe('项目相对路径（如 ["src/code/chains.ts"]）'),
          budget: z.number().int().min(300).max(4000).optional(),
        },
      },
      async (args) => {
        const list = (args.files ?? []).filter((s) => typeof s === 'string' && s.trim());
        if (!list.length) return fail('missing_files', '给项目相对路径列表（≤20 个文件）。');
        const reports = list.map((f) => shellCheckFile(projectRoot, nodePath.resolve(projectRoot, f)));
        return emit(renderShellCheck(reports, pick(args.budget, 1500)));
      },
    );

  // v3-c 收尾闸（2026-10-26）：触碰文件 → 白名单断言核对（warn 级，不阻塞；supersede 走 CLI）
  // 看到 @ctl 注释就用它：这行是什么约束、E 号指哪、这一行演什么角色（只读）
  if (exposed('shell_why'))
    server.registerTool(
      'shell_why',
      {
        title: '这行 @ctl 是什么：壳详情（只读）',
        description:
          '【读代码时看到 `// @ctl <Mxx> <E号> <行角色> · codemap shell why <E号> @ctl-end` 就用它】把这行标注当场翻译给不认识协议的人看：①约束类别（Mxx＝FRAMEWORK 哪个模型、不变量原文、kind、结构级还是词法级核验）②约束 E 号（库里哪条＋对没对上）③本行角色 ④同一条约束的其它落点行。**正文不在注释里，从库里取**（注释只回答"这行归哪条规矩管"）。给 `file`(+`line`) 查某一行；给 `eid` 反查"这条约束在代码里守哪儿"。只读。不知道 @ctl 是什么、或打算把它当普通注释忽略时，先调这个。',
        inputSchema: {
          file: z.string().optional().describe('项目相对路径，如 "src/core/preflight.ts"（与 eid 二选一）'),
          line: z.number().int().min(1).optional().describe('只看这一行的标注；不给＝列本文件全部'),
          eid: z.union([z.string(), z.number()]).optional().describe('按约束号反查落点：E-9170 或 9170（与 file 二选一）'),
          budget: z.number().int().min(400).max(4000).optional(),
        },
      },
      async (args) => {
        const n = typeof args.eid === 'number' ? args.eid : Number(/(\d+)/.exec(String(args.eid ?? ''))?.[1] ?? 0);
        if (n > 0) return emit(renderShellWhyEid(shellWhyEid(projectRoot, db, n), pick(args.budget, 2000)));
        if (!args.file) return fail('missing_target', '给 file（可带 line）或 eid：一个要查的行/文件，或一个约束号。');
        return emit(renderShellWhy(shellWhy(projectRoot, nodePath.resolve(projectRoot, args.file), db, args.line), pick(args.budget, 2000)));
      },
    );

  // v3-c 收尾闸（2026-10-26）：触碰文件 → 白名单断言核对（warn 级，不阻塞；supersede 走 CLI）
  if (exposed('constraint_check'))
    server.registerTool(
      'constraint_check',
      {
        title: '收尾闸：改后约束核验（只读）',
        description:
          '【C 收口·warn】对触碰的文件核**白名单**约束（L1＋带断言的 active/candidate）：形态 ok/changed + 显式 --assert 才跑断言；红只有两个出口（改回代码 / CLI supersede 带 reason）。永远不阻塞（warn 级）；L2 自动约束不进闸只折叠计数。收尾前调它一次。',
        inputSchema: {
          files: z.array(z.string()).max(20).describe('项目相对路径（本次改动触碰面）'),
          assert: z.boolean().optional().describe('缺省 false：只核形态；true 才跑断言（秒级~60s 封顶）'),
          budget: z.number().int().min(300).max(4000).optional(),
        },
      },
      async (args) => {
        const list = (args.files ?? []).filter((s: string) => typeof s === 'string' && s.trim());
        if (!list.length) return fail('missing_files', '给本次改动触碰的文件路径（≤20 个）。');
        const rep = gateCheck(db, projectRoot, list, { assert: !!args.assert });
        return emit(renderGate(rep));
      },
    );

  // L1（2026-10-24）：把真实 bug 修复记成最高级约束；必须带 commit/repro/test 证据
  if (exposed('bugfix_record'))
    server.registerTool(
      'bugfix_record',
      {
        title: '记录 L1 事故约束（写）',
        description:
          '【C1 真实 bug 修复后】把**开发中真实修过的 bug**记成最高级约束（tier=bugfix）：症状、修法、改这段代码时必须守住的范围。必须带 commit 或 repro/test 之一；同 kind+statement+commit+sites 幂等。自动分析/推断出来的规则是 L2，不要走这里。',
        inputSchema: {
          symptom: z.string().min(4).describe('当时坏成什么样：残影／点不中／新建变打开…'),
          statement: z.string().min(4).describe('一条规则：后面改这段代码必须守住什么'),
          sites: z
            .array(z.union([z.number().int(), z.string().min(1)]))
            .min(1)
            .describe('目标代码符号。**直接给 file#symbol 即可（如 web2d/index.html#freezeLayout），不必先查 E 号**；也收 E-号/ref'),
          kind: z.string().optional().describe('FRAME/PRIORITY/GESTURE/STATE 优先；也可复用 ORDER/BOUND/GUARD/VERSION/IDEMPOTENT/POLICY'),
          commit: z.string().optional().describe('修复提交（如短 hash）'),
          repro: z.string().optional().describe('复现方式（如 ?probe=8、点击序列）'),
          test: z.string().optional().describe('回归测试位置/命令'),
          fix: z.string().optional().describe('修法一句话'),
          attention: z.string().optional().describe('改这段代码时的具体范围/顺序/互斥（给 AI 读）'),
          protects: z.string().optional().describe('保护的数据/状态（DOM 节点数、位置通道、命中优先级）'),
          author: z.enum(['agent', 'human']).optional(),
        },
      },
      async (args) => {
        const r = recordBugfix(svc, db, {
          symptom: args.symptom,
          statement: args.statement,
          sites: args.sites,
          kind: args.kind,
          commit: args.commit,
          repro: args.repro,
          test: args.test,
          fix: args.fix,
          attention: args.attention,
          protects: args.protects,
          author: args.author,
        });
        if (!r.ok) return fail(r.reason, r.hint);
        return emit(renderBugfixRecord(r.data));
      },
    );

  // S2：从 L1 事故的修复 diff 推断候选（只读，不自动升/不 gate）
  if (exposed('constraint_infer'))
    server.registerTool(
      'constraint_infer',
      {
        title: '从事故推断候选约束（只读）',
        description:
          '【B6 可选 / C3】拿一条 L1 事故（tier=bugfix）的 commit diff，推断修复所立的守卫/顺序/优先级候选；标注是否已被现有约束覆盖、验证等级（command/test/needs-browser）。候选是推断，不是事实；默认不写库；要存 L2 用 CLI codemap infer E-事故 --save。',
        inputSchema: {
          eid: refSchema.describe('L1 事故约束（E-号或 ref）'),
          max: z.number().int().min(1).max(8).optional(),
          budget: z.number().int().min(300).max(4000).optional(),
        },
      },
      async (args) => {
        const eid = resolveTarget(args.eid);
        if (eid == null) return fail('missing_ref', '给 L1 事故约束的 E-号（如 "E-6633"）或 ref。');
        const r = inferConstraints(db, svc, eid, { max: args.max });
        if (!r.ok) return fail(r.reason, r.hint);
        return emit(renderInfer(r.data, undefined, undefined, pick(args.budget, 1600)));
      },
    );

  if (exposed('verify'))
    server.registerTool(
      'verify',
      {
        title: '改完算不算过（只读）',
        description: '【C4】最近几次测试运行：suite、成败、断言数、耗时。跑测试走 CLI（codemap verify --suite all），MCP 侧只读——避免工具调用带副作用。',
        inputSchema: {
          limit: z.number().int().min(1).max(20).optional(),
          budget: z.number().int().min(300).max(4000).optional(),
        },
      },
      async (args) => emit(renderVerify(verifyData(db, args.limit ?? 5), pick(args.budget, 600))),
    );

  if (exposed('pulse'))
    server.registerTool(
      'pulse',
      {
        title: '项目脉搏（在推进还是打转）',
        description:
          '近 N 天：git 提交、元素净增、字段写入（人/机）、同值比例、抽取次数、红转绿（missing→done）。判断"有没有真的在往前走"。',
        inputSchema: {
          days: z.number().int().min(1).max(90).optional(),
          budget: z.number().int().min(300).max(4000).optional(),
        },
      },
      async (args) => emit(renderPulse(pulseData(db, projectRoot, args.days ?? 14), pick(args.budget, 700))),
    );

  if (exposed('design_vs_code'))
    server.registerTool(
      'design_vs_code',
      {
        title: '设计 ↔ 代码对账（红/灰）',
        description:
          '红＝设计元素 missing/partial 且没有任何 implements 边（设计有、代码无）；灰＝code_module 没有入向 implements（代码有、设计无）。',
        inputSchema: {
          limit: z.number().int().min(1).max(20).optional(),
          budget: z.number().int().min(300).max(4000).optional(),
        },
      },
      async (args) => emit(renderReconcile(reconcileData(db, args.limit ?? 8), pick(args.budget, 700))),
    );

  if (exposed('relation_create'))
    server.registerTool(
      'relation_create',
      {
        title: '补边（AI 提议，默认 pending）',
        description:
          '在两点之间建一条 manual 边；**agent 建的边默认 pending**，人确认后才生效（D18）。已存在的 active 边不降级；同内容重复提议是幂等。kind 限白名单（有 serves/injects/guards/stores 等语义边）。',
        inputSchema: {
          src: refSchema,
          dst: refSchema,
          kind: z.string().describe('关系 kind，如 serves / injects / guards / stores / depends_on'),
          label: z.string().optional(),
          note: z.string().optional().describe('为什么连——写理由，不写"看起来相关"'),
        },
      },
      async (args) => {
        const r = runBatch(db, 'mcp', { tool: 'relation_create', src: args.src, dst: args.dst, kind: args.kind }, () =>
          relationCreate(db, svc, { src: args.src, dst: args.dst, kind: args.kind, label: args.label, note: args.note }),
        );
        if (!r.ok) return fail(r.reason, r.hint);
        return emit(renderRelation(r.data));
      },
    );

  if (exposed('relation_set_status'))
    server.registerTool(
      'relation_set_status',
      {
        title: '边状态确认（人的动作）',
        description:
          '把 pending 边置为 active（= 人确认，D18）或撤回为 pending。**只在用户明确说"确认/通过"后调 active**；agent 不能替人拍板。',
        inputSchema: {
          src: refSchema,
          dst: refSchema,
          kind: z.string(),
          status: z.enum(['active', 'pending']),
        },
      },
      async (args) => {
        const r = runBatch(db, 'mcp', { tool: 'relation_set_status', src: args.src, dst: args.dst, kind: args.kind, status: args.status }, () =>
          setRelationStatus(db, { src: args.src, dst: args.dst, kind: args.kind, status: args.status, by: 'agent' }),
        );
        if (!r.ok) return fail(r.reason, r.hint);
        return emit(renderRelation(r.data));
      },
    );

  if (exposed('change_record'))
    server.registerTool(
      'change_record',
      {
        title: '改动登记（intent）',
        description:
          '【C4 每次改完都要】登记 elements[] + intent（写用户意图，不写"修改了文件"）。进 changes 表与批次，change_feed 能看到；不是替代 git，是补"为什么改"。约束写入（bugfix_record / constraint_declare）与这条分开。',
        inputSchema: {
          elements: z.array(refSchema).describe('这次改动涉及的 E 号，如 ["E-142","E-1"]'),
          intent: z.string().describe('用户意图，如"让多项目 brief 显示 scope 项目树"'),
          summary: z.string().optional(),
        },
      },
      async (args) => {
        const r = runBatch(db, 'mcp', { tool: 'change_record' }, () =>
          changeRecord(db, { elements: args.elements, intent: args.intent, summary: args.summary }),
        );
        if (!r.ok) return fail(r.reason, r.hint);
        return emit(renderChangeRecord(r.data));
      },
    );

  if (exposed('field_confirm'))
    server.registerTool(
      'field_confirm',
      {
        title: '字段核对（ai_confirm，不碰 aligned）',
        description:
          '交核对结论：verdict=consistent/unsupported/contradicted/incomplete，写 alignments；字段状态到 **ai_confirm**。aligned 仍只能人拍（D11）；已 aligned 的字段拒绝覆盖。',
        inputSchema: {
          eid: refSchema,
          key: z.string().describe('字段名，如 "transport"'),
          verdict: z.enum(['consistent', 'unsupported', 'contradicted', 'incomplete']),
          findings: z.string().optional().describe('证据与说明（哪份文件/哪行）'),
        },
      },
      async (args) => {
        const r = runBatch(db, 'mcp', { tool: 'field_confirm', eid: args.eid, key: args.key }, () =>
          fieldConfirm(db, { eid: args.eid, key: args.key, verdict: args.verdict, findings: args.findings }),
        );
        if (!r.ok) return fail(r.reason, r.hint);
        return emit(renderFieldConfirm(r.data));
      },
    );

  if (exposed('inbox'))
    server.registerTool(
      'inbox',
      {
        title: '收件箱（待处理项）',
        description: '会话开头自检：未关闭讨论（人留的问题/待回）+ stale 字段数 + pending 边数。回话用 thread_post，核对用 field_confirm。',
        inputSchema: { limit: z.number().int().min(1).max(30).optional(), budget: z.number().int().min(300).max(4000).optional() },
      },
      async (args) => emit(renderInbox(inboxData(db, args.limit ?? 8), pick(args.budget, 700))),
    );

  if (exposed('thread_post'))
    server.registerTool(
      'thread_post',
      {
        title: '留言（人机交流）',
        description:
          '在某元素上发一条消息：优先落到该元素未关闭的 thread，没有就新建。人机共用同一串；AI 回复也走这里（author=agent）。',
        inputSchema: {
          eid: refSchema,
          body: z.string().describe('留言正文（说清楚结论/追问/下一步）'),
          title: z.string().optional().describe('新建 thread 时的标题'),
        },
      },
      async (args) => {
        const r = runBatch(db, 'mcp', { tool: 'thread_post', eid: args.eid }, () =>
          threadPost(db, svc, { eid: args.eid, body: args.body, title: args.title }),
        );
        if (!r.ok) return fail(r.reason, r.hint);
        return emit(renderThreadPost(r.data));
      },
    );

  if (exposed('view_get'))
    server.registerTool(
      'view_get',
      {
        title: '当前视角（人在看哪批）',
        description:
          '读 2D 上报的当前视角：项目、选中元素、展开的组、**可见 E 号**（人问"屏幕上这些"就以此为准）。目前只支持 current；命名视角保存待 E-186。',
        inputSchema: {
          name: z.string().optional().describe('视角名；目前只支持 current（默认）'),
          budget: z.number().int().min(300).max(4000).optional(),
        },
      },
      async (args) => {
        const name = (args.name ?? 'current').trim();
        if (name !== 'current') {
          return fail('not_found', '目前只有 current 视角；命名视角保存待 E-186（视角保存无 UI）。');
        }
        return emit(renderView(currentView(db), pick(args.budget, 600)));
      },
    );

  if (exposed('curation_set'))
    server.registerTool(
      'curation_set',
      {
        title: '裁剪授权（隐藏/淡化/关注）',
        description:
          '仅当用户明确授权时调用：设置元素或字段的 attention（watch/normal/muted/hidden）。只影响显示与默认清单，**不影响存在、impact、code_map**；hidden 的信息 AI 不再主动提，恢复用 normal（复推禁令：恢复前先问）。',
        inputSchema: {
          eid: refSchema,
          key: z.string().optional().describe('字段名；省略＝整个元素（*）'),
          attention: z.enum(['watch', 'normal', 'muted', 'hidden']),
          note: z.string().optional(),
        },
      },
      async (args) => {
        const r = runBatch(db, 'mcp', { tool: 'curation_set', eid: args.eid, key: args.key ?? '*', attention: args.attention }, () =>
          curationSet(db, svc, { eid: args.eid, key: args.key, attention: args.attention, note: args.note }),
        );
        if (!r.ok) return fail(r.reason, r.hint);
        return emit(renderCuration(r.data));
      },
    );

  return { server, close: () => db.close() };
}

export async function startMcpServer(projectRoot: string): Promise<void> {
  const { server, close } = createServer(projectRoot);
  const transport = new StdioServerTransport();
  process.on('SIGINT', () => {
    close();
    process.exit(0);
  });
  await server.connect(transport);
  // 写入归属：clientInfo 要等 initialize（以及 initialized 通知）之后才有，所以挂 oninitialized
  server.server.oninitialized = () => {
    const who = server.server.getClientVersion?.();
    setWriteActor(who ? `${who.name}${who.version ? `/${who.version}` : ''}` : null);
    process.stderr.write(`[codemap] MCP ready (project=${projectRoot}, client=${who?.name ?? 'unknown'})\n`);
  };
}
