/** 2D 首屏 HTTP 服务：GET 只读（/ 单页；/api/overview|graph|element|eval）＋ POST 写（/api/create|link|field|unlink，仅本机）。默认 127.0.0.1:43130。 */

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { openDb, runBatch } from '../store/db.js';
import { ElementService } from '../core/elements.js';
import { getChange, listChanges } from '../core/logic.js';
import { groupChange } from '../core/logic-group.js';
import { auditChange } from '../core/logic-audit.js';
import { checkSplit } from '../core/logic-split.js';
import { gapReport } from '../core/logic-gaps.js';
import { peekCommit } from '../core/logic-peek.js';
import { diffSlots, semanticLevel, slotsFor } from '../core/slots.js';
import { graphData, overviewData, stateData } from '../core/overview.js';
import { capEvalData, renderCapEval } from '../core/cap-eval.js';
import { listProjects, mergeProjects, projectIdForRoot, projectTree, scanProject, setProjectParent } from '../core/projects.js';
import { currentView, saveCurrentView, type ViewSpec } from '../core/view.js';

export interface UiServerOptions {
  port?: number;
  host?: string;
}

export interface UiServerHandle {
  url: string;
  port: number;
  close: () => void;
}

const STATIC_FILES = {
  index: () => fileURLToPath(new URL('../../web2d/index.html', import.meta.url)),
  main: () => fileURLToPath(new URL('../../web2d/main.html', import.meta.url)),
  eval: () => fileURLToPath(new URL('../../web2d/eval.html', import.meta.url)),
  logic: () => fileURLToPath(new URL('../../web2d/logic.html', import.meta.url)),
} as const;
type StaticKind = keyof typeof STATIC_FILES;

const MISSING: Record<StaticKind, string> = {
  index: '<h1>web2d/index.html 缺失</h1><p>运行 npm run build 后再试（copy-assets 不会复制 web2d，请保留仓内文件）。</p>',
  main: '<h1>web2d/main.html 缺失</h1><p>项目目录页缺失：请恢复 web2d/main.html。</p>',
  eval: '<h1>web2d/eval.html 缺失</h1><p>评价体系页缺失：请恢复 web2d/eval.html。</p>',
  logic: '<h1>web2d/logic.html 缺失</h1><p>逻辑变更页缺失：请恢复 web2d/logic.html。</p>',
};

/**
 * 静态页按 mtime 缓存（2026-11-03）：原来只在**进程启动时读一次**，
 * 改完 web2d/*.html 刷新浏览器看不到变化——必须先 kill 再起 ui，很容易误判成"改坏了"。
 * 现在每请求 stat 一次（微秒级），mtime 变就重读；不用重启。
 */
const staticCache = new Map<StaticKind, { mtimeMs: number; body: string }>();

function staticHtml(kind: StaticKind): string {
  const p = STATIC_FILES[kind]();
  try {
    const mtimeMs = statSync(p).mtimeMs;
    const hit = staticCache.get(kind);
    if (hit && hit.mtimeMs === mtimeMs) return hit.body;
    const body = readFileSync(p, 'utf8');
    staticCache.set(kind, { mtimeMs, body });
    return body;
  } catch {
    return MISSING[kind];
  }
}

function json(res: ServerResponse, code: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(text);
}

function isLoopback(addr: string | undefined): boolean {
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > 256 * 1024) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>);
      } catch {
        reject(new Error('invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

const asNum = (v: unknown): number => Number(String(v ?? '').replace(/^E-?/i, ''));
const asStr = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);

export async function startUiServer(projectRoot: string, opts: UiServerOptions = {}): Promise<UiServerHandle> {
  const db = openDb(projectRoot);
  const svc = new ElementService(db);
  const port = opts.port ?? 43130;
  const host = opts.host ?? '127.0.0.1';
  // 静态页不再在这里缓存：走 staticHtml(kind)（mtime 变了就重读，改 web2d 不用重启）
  // 懒刷新：同一项目 3 秒内不重复扫（页面点击会连着触发）
  const lastScan = new Map<string, number>();

  function handleWrite(res: ServerResponse, pathname: string, body: Record<string, unknown>): void {
    if (pathname === '/api/create') {
      const type = asStr(body.type);
      const name = asStr(body.name);
      if (!type || !name) return void json(res, 200, { ok: false, reason: 'missing_type_or_name', hint: '新建需要 type 与 name' });
      const fields: Record<string, unknown> = {};
      const lz = asStr(body.label_zh);
      if (lz) fields.label_zh = { value: lz, inferred: true };
      const layer = asStr(body.layer);
      if (layer) fields.layer = { value: layer, inferred: true };
      const role = asStr(body.role);
      if (role) fields.role = { value: role, inferred: true };
      const r = svc.upsert({
        type,
        name,
        summary: asStr(body.summary),
        fields: Object.keys(fields).length ? fields : undefined,
        authorKind: 'human',
        author: 'user',
      });
      if (!r.ok) return void json(res, 200, r);
      return void json(res, 200, { ok: true, data: { eid: r.data.eid, ref: r.data.ref, name: r.data.name, type: r.data.type } });
    }
    if (pathname === '/api/link') {
      const src = asNum(body.src);
      const dst = asNum(body.dst);
      const kind = asStr(body.kind);
      if (!src || !dst || !kind) return void json(res, 200, { ok: false, reason: 'missing_args', hint: '连线需要 src/dst/kind' });
      const r = svc.link({ src, dst, kind, label: asStr(body.label), note: asStr(body.note), author: 'user', authorKind: 'human' });
      return void json(res, 200, r);
    }
    if (pathname === '/api/unlink') {
      const id = asNum(body.id);
      if (id) return void json(res, 200, svc.removeEdgeById(id));
      const src = asNum(body.src);
      const dst = asNum(body.dst);
      const kind = asStr(body.kind);
      if (!src || !dst || !kind) return void json(res, 200, { ok: false, reason: 'missing_args', hint: '删线需要 id 或 src/dst/kind' });
      return void json(res, 200, svc.unlink(src, dst, kind));
    }
    if (pathname === '/api/edge') {
      const id = asNum(body.id);
      if (!id) return void json(res, 200, { ok: false, reason: 'missing_args', hint: '改连线需要 id（L-n）' });
      const patch: { label?: string | null; note?: string | null } = {};
      if (typeof body.label === 'string') patch.label = body.label;
      if (typeof body.note === 'string') patch.note = body.note;
      return void json(res, 200, svc.setEdge(id, patch));
    }
    if (pathname === '/api/curation') {
      const eid = asNum(body.eid);
      const attention = asStr(body.attention);
      if (!eid || !attention) return void json(res, 200, { ok: false, reason: 'missing_args', hint: '裁剪需要 eid 与 attention' });
      return void json(res, 200, svc.setCuration(eid, attention as 'watch' | 'normal' | 'muted' | 'hidden', asStr(body.key) ?? '*'));
    }
    if (pathname === '/api/field') {
      const eid = asNum(body.eid);
      const key = asStr(body.key);
      if (!eid || !key) return void json(res, 200, { ok: false, reason: 'missing_args', hint: '改字段需要 eid/key' });
      let value: unknown = body.value;
      if (typeof value === 'string') {
        try {
          value = JSON.parse(value);
        } catch {
          /* 保持字符串 */
        }
      }
      const r = svc.upsert({
        eid,
        fields: { [key]: { value } },
        expectedVersion: typeof body.expectedVersion === 'number' ? body.expectedVersion : undefined,
        authorKind: 'human',
        author: 'user',
      });
      if (!r.ok) return void json(res, 200, r);
      const f = r.data.fields.find((x) => x.key === key);
      return void json(res, 200, { ok: true, data: { eid, key, version: f?.version ?? null, state: f?.state ?? null } });
    }
    if (pathname === '/api/group') {
      // 把已存在的 A 指定为父、用 groups 边包住 B（不新建父元素）
      const src = asNum(body.src), dst = asNum(body.dst);
      if (!src || !dst || src === dst) return void json(res, 400, { ok: false, reason: 'bad_src_dst', hint: 'src/dst 必须是两个不同的 E 号' });
      const r = svc.link({ src, dst, kind: 'groups', provenance: 'manual', author: 'user' });
      if (!r.ok) return void json(res, 200, r);
      return void json(res, 200, { ok: true, data: r.data });
    }
    if (pathname === '/api/merge') {
      const sources = Array.isArray(body.sources) ? (body.sources as unknown[]).map(asNum).filter((n) => n > 0) : [];
      const mode = asStr(body.mode) === 'absorb' ? 'absorb' : 'group';
      const r = svc.merge({ sources, mode, name: asStr(body.name), type: asStr(body.type), note: asStr(body.note), author: 'user' });
      if (!r.ok) return void json(res, 200, r);
      return void json(res, 200, { ok: true, data: { eid: r.data.eid, name: r.data.name, type: r.data.type } });
    }
    if (pathname === '/api/project/scan') {
      const name = asStr(body.name);
      if (!name) return void json(res, 200, { ok: false, reason: 'missing_name', hint: '扫描需要 name' });
      const now = Date.now();
      const prev = lastScan.get(name) ?? 0;
      if (!body.force && now - prev < 3000) {
        return void json(res, 200, { ok: true, data: { skipped: true, reason: 'throttled', project: name } });
      }
      lastScan.set(name, now);
      const r = scanProject(db, svc, { scope: asStr(body.scope), project: name, force: !!body.force });
      return void json(res, 200, r);
    }
    if (pathname === '/api/project/merge') {
      const name = asStr(body.name);
      const sources = Array.isArray(body.sources) ? (body.sources as unknown[]).map(String) : [];
      if (!name || sources.length < 2) {
        return void json(res, 200, { ok: false, reason: 'need_two_sources', hint: '合并需要 name 与至少两个 sources' });
      }
      const r = mergeProjects(db, svc, { name, sources, note: asStr(body.note), root: asStr(body.root) });
      return void json(res, 200, r);
    }
    if (pathname === '/api/project/parent') {
      const child = asStr(body.child);
      if (!child) return void json(res, 200, { ok: false, reason: 'missing_child', hint: '需要 child' });
      const parent = typeof body.parent === 'string' && body.parent.trim() ? body.parent.trim() : null;
      const r = setProjectParent(db, svc, child, parent);
      return void json(res, 200, r);
    }
    json(res, 404, { ok: false, reason: 'not_found', hint: '未知写接口' });
  }

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', `http://${host}:${port}`);
    if (req.method === 'POST') {
      if (!isLoopback(req.socket.remoteAddress)) return void json(res, 403, { ok: false, reason: 'not_local', hint: '写操作只允许本机（localhost）' });
      let body: Record<string, unknown>;
      try {
        body = await readBody(req);
      } catch (e) {
        return void json(res, 400, { ok: false, reason: 'bad_body', hint: e instanceof Error ? e.message : String(e) });
      }
      try {
        // 视角上报不产批次（否则每次 render 都污染 change_feed）；其余 UI 写＝一个批次
        if (url.pathname === '/api/view/current') {
          return void json(res, 200, saveCurrentView(db, body as unknown as ViewSpec));
        }
        runBatch(db, 'ui', { route: url.pathname }, () => handleWrite(res, url.pathname, body));
      } catch (e) {
        json(res, 500, { ok: false, reason: 'server_error', hint: e instanceof Error ? e.message : String(e) });
      }
      return;
    }
    if (req.method !== 'GET') return void json(res, 405, { error: 'GET or POST only' });
    try {
      if (url.pathname === '/' || url.pathname === '/index.html' || url.pathname === '/main') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        res.end(staticHtml('main'));
        return;
      }
      if (url.pathname === '/2d') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        res.end(staticHtml('index'));
        return;
      }
      if (url.pathname === '/eval') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        res.end(staticHtml('eval'));
        return;
      }
      // 逻辑变更页（step1：只展示声明；diff/越界在 step2，页面会自己标明"未实测"）
      if (url.pathname === '/logic') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        res.end(staticHtml('logic'));
        return;
      }
      if (url.pathname === '/api/logic/changes') {
        const limit = Number(url.searchParams.get('limit') ?? 60);
        const project = Number(url.searchParams.get('project') ?? '');
        const pid = Number.isFinite(project) && project > 0 ? project : undefined;
        return void json(res, 200, { ok: true, data: { items: listChanges(db, Number.isFinite(limit) ? limit : 60, pid) } });
      }
      // 账本按项目分开：只列"有账"的项目（+ 前端当前项目自己补进来）
      if (url.pathname === '/api/logic/projects') {
        const counts = db
          .prepare('SELECT project_id, COUNT(*) n FROM changes WHERE project_id IS NOT NULL GROUP BY project_id')
          .all() as Array<{ project_id: number; n: number }>;
        const byId = new Map(counts.map((r) => [Number(r.project_id), Number(r.n)]));
        const items = listProjects(db)
          .map((p) => ({ id: p.id, name: p.name, kind: p.kind, changes: byId.get(p.id) ?? 0 }))
          .filter((p) => p.changes > 0)
          .sort((a, b) => b.changes - a.changes);
        // URL 指定了一个还没账的项目：也要能显示它的真名，不能只剩「项目 #4」
        const want = Number(url.searchParams.get('project') ?? '');
        if (Number.isFinite(want) && want > 0 && !items.some((p) => p.id === want)) {
          const p = listProjects(db).find((x) => x.id === want);
          if (p) items.push({ id: p.id, name: p.name, kind: p.kind, changes: 0 });
        }
        return void json(res, 200, { ok: true, data: { items } });
      }
      if (url.pathname === '/api/logic/change') {
        const id = Number(url.searchParams.get('id') ?? '');
        if (!Number.isFinite(id) || id <= 0) return void json(res, 400, { ok: false, reason: 'bad_id', hint: '需要 ?id=C-号' });
        const r = getChange(db, id);
        return void json(res, 200, r);
      }
      // 故事分组：把 N 个单元压成"必读 N 个 + 其余折叠"。故事来自声明，不来自调用图
      if (url.pathname === '/api/logic/groups') {
        const id = Number((url.searchParams.get('change') ?? url.searchParams.get('id') ?? '').replace(/^C-?/i, ''));
        if (!Number.isFinite(id) || id <= 0) return void json(res, 400, { ok: false, reason: 'bad_id', hint: '需要 ?change=C-号' });
        const one = getChange(db, id);
        if (!one.ok) return void json(res, 200, one);
        try {
          return void json(res, 200, { ok: true, data: groupChange(db, projectRoot, one.data) });
        } catch (e) {
          return void json(res, 200, { ok: false, reason: 'group_failed', hint: (e as Error).message });
        }
      }
      // 追认：给一条没入账的提交现场算一次实测（不落库，只读）
      if (url.pathname === '/api/logic/peek') {
        const sha = (url.searchParams.get('sha') ?? '').trim();
        if (!sha) return void json(res, 400, { ok: false, reason: 'bad_sha', hint: '需要 ?sha=<提交>' });
        try {
          const r = peekCommit(db, projectRoot, sha);
          return void json(res, 200, 'error' in r ? { ok: false, reason: 'peek_failed', hint: r.error } : { ok: true, data: r });
        } catch (e) {
          return void json(res, 200, { ok: false, reason: 'peek_failed', hint: (e as Error).message });
        }
      }
      // 缺口：git log 里有、账本里没有的提交（动了代码的才点出来）
      if (url.pathname === '/api/logic/gaps') {
        const limit = Number(url.searchParams.get('limit') ?? 300);
        const project = Number(url.searchParams.get('project') ?? '');
        const pid = Number.isFinite(project) && project > 0 ? project : null;
        // 缺口＝git 提交 − 账本，只能按"这个仓"算；别的项目 git 根不同，先不拿本仓的缺口冒充它
        if (pid != null && pid !== projectIdForRoot(db, projectRoot)) {
          return void json(res, 200, { ok: true, data: null, hint: '这个项目暂不统计缺口：缺口要按它自己的 git 根算，本仓的缺口不能借给它。' });
        }
        try {
          return void json(res, 200, { ok: true, data: gapReport(db, projectRoot, Number.isFinite(limit) && limit > 0 ? limit : 300) });
        } catch (e) {
          return void json(res, 200, { ok: false, reason: 'gaps_failed', hint: (e as Error).message });
        }
      }
      // 拆解自检：故事靠行范围分开；重叠＝分不开，应合并。派生视图，现算不落库
      if (url.pathname === '/api/logic/split') {
        const id = Number((url.searchParams.get('change') ?? url.searchParams.get('id') ?? '').replace(/^C-?/i, ''));
        if (!Number.isFinite(id) || id <= 0) return void json(res, 400, { ok: false, reason: 'bad_id', hint: '需要 ?change=C-号' });
        const one = getChange(db, id);
        if (!one.ok) return void json(res, 200, one);
        try {
          return void json(res, 200, { ok: true, data: checkSplit(one.data) });
        } catch (e) {
          return void json(res, 200, { ok: false, reason: 'split_failed', hint: (e as Error).message });
        }
      }
      // 回审：纸面逐条 → 兑现/落空/无法判定。派生视图，现算不落库
      if (url.pathname === '/api/logic/audit') {
        const id = Number((url.searchParams.get('change') ?? url.searchParams.get('id') ?? '').replace(/^C-?/i, ''));
        if (!Number.isFinite(id) || id <= 0) return void json(res, 400, { ok: false, reason: 'bad_id', hint: '需要 ?change=C-号' });
        const one = getChange(db, id);
        if (!one.ok) return void json(res, 200, one);
        try {
          return void json(res, 200, { ok: true, data: auditChange(db, projectRoot, one.data) });
        } catch (e) {
          return void json(res, 200, { ok: false, reason: 'audit_failed', hint: (e as Error).message });
        }
      }
      // 六槽位：一句逻辑＝一条断言。带 base 就给「原来 vs 现在」+ 语义等级
      if (url.pathname === '/api/logic/slots') {
        const file = (url.searchParams.get('path') ?? '').trim();
        const unit = (url.searchParams.get('unit') ?? '').trim() || null;
        const base = (url.searchParams.get('base') ?? '').trim() || null;
        // head 只认提交号：老账的 scopeStat.head 存的是「工作区」，拿去 git show 会取不到 after。
        // 非 sha 一律当没传——读工作区，比拿坏 ref 报错更接近"现在"。
        const headRaw = (url.searchParams.get('head') ?? '').trim();
        const head = /^[0-9a-f]{6,40}$/i.test(headRaw) ? headRaw : null;
        if (!file) return void json(res, 400, { ok: false, reason: 'bad_path', hint: '需要 ?path=src/x.ts[&unit=fn][&base=sha][&head=sha]' });
        try {
          // 有 head 就按那条提交读"现在"：老账查的是当时的代码，不是今天的工作区
          const now = slotsFor(db, projectRoot, head ? { path: file, unit, commit: head } : { path: file, unit });
          const was = base ? slotsFor(db, projectRoot, { path: file, unit, commit: base }) : null;
          if ('error' in now) {
            // 取不到"现在"也别给一堵墙：有"原来"就先摆出来，缺哪边写清哪边
            if (was && !('error' in was)) {
              return void json(res, 200, { ok: true, data: { after: null, before: was, changed: [], level: null, note: now.error } });
            }
            return void json(res, 200, { ok: false, reason: 'no_after', hint: now.error });
          }
          if (!base) return void json(res, 200, { ok: true, data: { after: now, before: null, changed: [], level: null } });
          if (!was || 'error' in was) {
            return void json(res, 200, {
              ok: true,
              data: { after: now, before: null, changed: [], level: null, note: was ? was.error : '没给 base' },
            });
          }
          const changed = diffSlots(was, now);
          return void json(res, 200, {
            ok: true,
            data: { after: now, before: was, changed, level: semanticLevel(changed.map((c) => c.slot)) },
          });
        } catch (e) {
          return void json(res, 200, { ok: false, reason: 'slots_failed', hint: (e as Error).message });
        }
      }
      if (url.pathname === '/api/projects') {
        const flat = listProjects(db);
        return void json(res, 200, {
          ok: true,
          data: { tree: projectTree(db), flat, unscanned: flat.filter((p) => !p.lastIndexed).map((p) => p.name) },
        });
      }
      if (url.pathname === '/api/overview') return void json(res, 200, overviewData(db, projectRoot));
      // C6 评价结果：只读 md（唯一事实源）→ 结构化 + 机检；format=text 给终端/agent 用
      if (url.pathname === '/api/eval') {
        const data = capEvalData(projectRoot);
        if (url.searchParams.get('format') === 'text') {
          res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
          res.end(renderCapEval(data, Number(url.searchParams.get('budget') ?? 3000)) + '\n');
          return;
        }
        return void json(res, 200, { ok: true, data });
      }
      if (url.pathname === '/api/view/current') return void json(res, 200, { ok: true, data: currentView(db) });
      if (url.pathname === '/api/state') return void json(res, 200, stateData(db, url.searchParams.get('project') ?? undefined, Number(url.searchParams.get('since') ?? 0)));
      if (url.pathname === '/api/graph') return void json(res, 200, graphData(db, url.searchParams.get('project') ?? undefined));
      if (url.pathname === '/api/element') {
        const raw = url.searchParams.get('eid') ?? '';
        const eid = /^(?:E-?)?(\d+)$/i.exec(raw)?.[1];
        const key = eid ? Number(eid) : raw;
        if (key === '' || key === undefined) return void json(res, 400, { error: 'eid required' });
        return void json(res, 200, svc.get(key as number | string, true));
      }
      return void json(res, 404, { error: 'not found' });
    } catch (err) {
      return void json(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve());
  });
  return {
    url: `http://${host}:${port}`,
    port,
    close: () => {
      server.close();
      db.close();
    },
  };
}
