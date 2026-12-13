/**
 * 阶段 1＋2：TS/JS 确定性抽取（零 LLM，零 wasm）。
 *
 * 增量（M2.5）：
 * - 文件级懒刷新：sync_state 记 (mtime, size, sha)；未动过的文件跳过解析，只分析增量；
 * - 内容 sha 相同（mtime 变了但内容没变）→ 只更新 mtime，不重解析；
 * - 抽取器版本（meta.extractor_version）变化 → 强制全量；
 * - 嵌套项目：若某子目录已是另一个已登记项目的根，默认跳过（不重复造元素），
 *   只补一条 project --contains--> child project 的边；
 * - 人改过的字段（human_edit/ai_confirm/aligned）抽取器不覆盖。
 *
 * 产物：project / code_module / code_symbol 元素 + contains/imports 边 + code_locations。
 */

import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { resolveCalls } from './ts-resolve.js';
import type { ElementService } from '../core/elements.js';
import type { SqliteDatabase } from '../store/sqlite.js';
import { nowIso } from '../store/db.js';
import { buildFlows, flowRefSuffix, type CodeEdge, type CodeNodeInfo, type Sink } from './chains.js';
import { callEffects, assignEffects, type AssignShape } from './effects.js';
import { scanConstraints, type ConstraintHit } from './constraint-scan.js';
import { buildModelZones, collectModelFacts, groupZonesBySymbol } from './models.js';

/**
 * v3（2026-10-23）：链模型的地基三件——体范围 end_line 真值／html 内嵌 script 纳入／
 * calls＋triggers 边＋sink 终点，随后反向成链（src/code/chains.ts）。
 * 全部是**新增字段与新 kind 的边**：既有字段语义不变，既有查询（impact/graphData/roadmap/
 * design_vs_code）不新增任何它们按 kind 过滤会吃到的东西——除 calls/triggers 是真实结构边，
 * 它们会让 impact 多给出"谁调用我"，这是能力增强，不是行为回退。
 */
const EXTRACTOR_VERSION = '29';
const EXTS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.py']);
/** Python：v6 只抽顶层结构（def/class/常量＋注释原文），不连调用/终点边（宁缺毋滥） */
const PY_EXTS = new Set(['.py']);
/** html 只取其内嵌 <script>，行号与源文件一一对齐（2D 页是单文件零构建，不拆产品文件） */
const HTML_EXTS = new Set(['.html', '.htm']);
/** 单条注释入库上限（字符）：长注释截断并留 …，不把字段与渲染撑爆 */
const DOC_MAX = 420;
/** 改到这些属性＝写 DOM，是 UI 代码的链终点 */
// DOM 属性表／SQL 表名提取已迁到 src/code/effects.ts —— 语言知识的唯一落点，别在这里再留一份（双写必漂移）
/**
 * fixture 必须排除（2026-10-23 实测）：夹具是"形态示例"，不是这个项目的实现。
 * 它一旦被元素化，夹具里 `事件批次（P3）` 这种示例注释会在真库连出真边，
 * 把测试样本当成设计依据——示例里的理由不是理由。
 */
const SKIP_DIRS = new Set(['node_modules', 'dist', '.git', '.codemap', '.tmp-probe', 'coverage', '.venv', '.venv-onnx', 'venv', 'site-packages', '__pycache__', 'fixture']);

export interface ExtractOptions {
  excludes?: string[];
  maxFiles?: number;
  /** 强制全量（忽略 mtime/sha 与版本） */
  force?: boolean;
}

export interface ExtractStats {
  files: number;
  parsed: number;
  skipped: number;
  removed: number;
  nestedSkipped: number;
  modules: number;
  symbols: number;
  edges: number;
  partialModules: number;
  full: boolean;
  ms: number;
  truncated: boolean;
  /** 档 2：本次抽到注释的符号数／模块数 */
  docSymbols: number;
  docModules: number;
  /** 注释编号 → 约束元素 的回链条数（新增才算，重跑为 0） */
  docLinks: number;
  /** 注释引用了、但库里没有登记的编号＝理由正在流失的信号 */
  anchorMiss: Array<{ token: string; count: number }>;
  /** v3：解析失败被跳过的文件数（不影响其余文件） */
  parseFailed: number;
  /** v3：本次建成的链数 */
  flows: number;
  /** v3：链的位移——代码改完重扫一次就知道哪些链变了（成员集合 hash 对比） */
  flowDiff: { added: number; removed: number; changed: number; kept: number; samples: string[]; scope: 'full' | 'partial' };
  /** v4（E-2475）：跨文件 calls 边（命名导入）；无法解析的导入调用只计数不连边 */
  crossCalls: number;
  /** v7 名字解析（TS checker）新增的 calls 边 */
  resolvedCalls: number;
  crossUnresolved: number;
  /** v5（约束 P0）：本次建成/更新的约束点元素数（按 符号×kind 去重） */
  constraints: number;
  /** v6（模型扫描 v0）：本次建成的模型范围数（M01 状态机 + M02 仲裁 + M03 DOM 所有权 + M04 守卫-使用 + M10 双写 + M16 JS↔CSS） */
  modelZones: number;
}

interface ModAgg {
  exports: Array<{ name: string; kind: string; line: number; signature: string }>;
  files: string[];
  deps: Set<string>;
  algorithms: string[];
  /** 文件头注释（档 2），按文件顺序收集 */
  headDocs: Array<{ file: string; doc: string }>;
}

interface SymAgg {
  module: string;
  name: string;
  kind: string;
  line: number;
  /** 体范围真值（v3）：原来 end_line＝start_line，"这个符号引用了谁"根本无从计算 */
  endLine: number;
  signature: string;
  exported: boolean;
  file: string;
  /** 节点前紧邻注释的原文；空＝代码里没写过理由。绝不改写、绝不补全 */
  doc: string;
  /** 同文件内被这个符号调用的符号名 */
  calls: string[];
  /** 这个符号读到的项目级数据绑定（值聚焦的第二维） */
  reads: string[];
  /** 这个符号写到的终点（链的反向起点） */
  sinks: Sink[];
  /** 符号内注册的事件回调 */
  triggers: Array<{ selector: string; targets: string[] }>;
}

function walk(root: string, excludes: string[], maxFiles: number): { files: string[]; truncated: boolean } {
  const out: string[] = [];
  let truncated = false;
  const ex = excludes.map((e) => e.replace(/^\*\*\//, '').replace(/\/\*\*$/, '').replace(/\*/g, ''));
  const visit = (dir: string): void => {
    if (truncated) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const d of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, d.name);
      if (d.isDirectory()) {
        // fixture* 一律跳过：夹具是"形态示例"，不是这个项目的实现（2026-10-24：fixture-constraint 曾被漏进去）
        if (SKIP_DIRS.has(d.name) || /^fixture/i.test(d.name) || ex.some((e) => e && d.name === e)) continue;
        visit(full);
        continue;
      }
      const ext = path.extname(d.name).toLowerCase();
      if (d.name.endsWith('.d.ts')) continue;
      if (!EXTS.has(ext) && !HTML_EXTS.has(ext)) continue;
      if (out.length >= maxFiles) {
        truncated = true;
        return;
      }
      out.push(full);
    }
  };
  visit(root);
  return { files: out, truncated };
}

function hasExport(node: ts.Node): boolean {
  const mods = ts.canHaveModifiers(node) ? ts.getModifiers(node) ?? [] : [];
  return mods.some((m) => m.kind === ts.SyntaxKind.ExportKeyword || m.kind === ts.SyntaxKind.DefaultKeyword);
}

function sig(node: ts.Node): string {
  return node.getText().split('{')[0]!.replace(/\s+/g, ' ').trim().slice(0, 160);
}

// ---- 注释入库（档 2＝人写在代码里的理由）----
// 纪律：原文照抄，不改写、不补全、不翻译。注释没讲动机就是没讲——动机属档 3（AI 猜）或档 4（人讲），
// 由 element_upsert 带 inferred 落库，绝不在抽取器里伪造。

/** 去 /** *\/ 包裹与每行的 `*` 前缀；保留换行（原文性优先于紧凑） */
function cleanCommentRaw(raw: string): string {
  if (raw.startsWith('/*')) {
    return raw
      .replace(/^\/\*+\s?/, '')
      .replace(/\*\/\s*$/, '')
      .split('\n')
      .map((l) => l.replace(/^\s*\*+\s?/, '').replace(/\s+$/, ''))
      .join('\n')
      .trim();
  }
  return raw
    .split('\n')
    .map((l) => l.replace(/^\s*\/\/+\s?/, '').replace(/\s+$/, ''))
    .join('\n')
    .trim();
}

/** 噪声注释：许可证、工具指令、分节线、纯符号——不是"为什么"，别脏了字段 */
function isNoiseDoc(s: string): boolean {
  if (!s) return true;
  const t = s.replace(/\s+/g, ' ').trim();
  if (t.length < 4) return true;
  if (!/[A-Za-z0-9\u4e00-\u9fa5]/.test(t)) return true;
  if (/^[-=*#\s]+$/.test(t)) return true;
  return /^(eslint[- ]\w+|prettier[-\w]*|@(ts-|flow-)\w+|#region|#endregion|licen[cs]e\b|copyright\b|generated by\b|auto-?generated)/i.test(t);
}

function clipDoc(s: string): string {
  return s.length > DOC_MAX ? `${s.slice(0, DOC_MAX)}…` : s;
}

/** 取节点前紧邻的注释原文；与节点隔开 >1 行的注释视为不属于它 */
function leadingDoc(sf: ts.SourceFile, text: string, node: ts.Node): string {
  const nodeLine = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line;
  const ranges = ts.getLeadingCommentRanges(text, node.getFullStart()) ?? [];
  const parts: string[] = [];
  for (const r of ranges) {
    const endLine = sf.getLineAndCharacterOfPosition(r.end).line;
    if (nodeLine - endLine > 1) continue;
    const doc = cleanCommentRaw(text.slice(r.pos, r.end));
    if (!isNoiseDoc(doc)) parts.push(doc);
  }
  return parts.length ? clipDoc(parts.join('\n')) : '';
}

/** 文件头注释：文件最前的注释块；与下一块之间空行 >1 就不算文件头（那是下一个节点的注释） */
function fileHeadDoc(text: string): string {
  const ranges = ts.getLeadingCommentRanges(text, 0) ?? [];
  const parts: string[] = [];
  let prevEnd = -1;
  for (const r of ranges) {
    const gap = text.slice(prevEnd < 0 ? 0 : prevEnd, r.pos);
    if (prevEnd >= 0 && (gap.match(/\n/g) ?? []).length > 1) break;
    const doc = cleanCommentRaw(text.slice(r.pos, r.end));
    if (!isNoiseDoc(doc)) parts.push(doc);
    prevEnd = r.end;
    if (parts.length >= 2) break;
  }
  return parts.length ? clipDoc(parts.join('\n')) : '';
}

/** 找出已经登记为项目的子目录（跨 scope），用于"跳过已分析的子文件夹" */
function nestedProjects(db: SqliteDatabase, root: string): Array<{ name: string; abs: string }> {
  const rows = db
    .prepare('SELECT p.name, p.root, s.roots FROM projects p LEFT JOIN scopes s ON s.id = p.scope_id')
    .all() as Array<{ name: string; root: string; roots: string | null }>;
  const out: Array<{ name: string; abs: string }> = [];
  for (const r of rows) {
    let base = process.cwd();
    try {
      const roots = r.roots ? (JSON.parse(r.roots) as string[]) : [];
      if (roots[0]) base = roots[0]!;
    } catch {
      /* ignore */
    }
    const abs = path.isAbsolute(r.root) ? path.normalize(r.root) : path.resolve(base, r.root);
    if (abs === path.normalize(root)) continue;
    if (abs.startsWith(path.normalize(root) + path.sep)) out.push({ name: r.name, abs });
  }
  return out;
}

/** Python v6：行级抽顶层 def/class/常量。只认**视觉顶格**的结构；
 *  注释与 docstring 原文入库（不改写），不连 calls/终点边——Python 没有现成 AST，宁缺毋滥。 */
interface PyDecl {
  name: string;
  kind: string;
  line: number;
  endLine: number;
  signature: string;
  exported: boolean;
  doc: string;
}

interface PyScan {
  headDoc: string;
  decls: PyDecl[];
  algorithms: string[];
  exports: Array<{ name: string; kind: string; line: number; signature: string }>;
  /** 顶层 import/from 的模块名（原样，交给持久化阶段解析成本项目模块） */
  imports: string[];
}

function clipPyDoc(s: string): string {
  const t = s.trim();
  return t.length > DOC_MAX ? t.slice(0, DOC_MAX) + '…' : t;
}

/** 从 start 行开始的 `"""`/`'''` 块取原文（同行的闭合也算） */
function pyTripleText(lines: string[], start: number, quote: string): string {
  const body: string[] = [];
  const first = lines[start]!.trim().slice(3);
  const closeAt = first.indexOf(quote);
  if (closeAt >= 0) return clipPyDoc(first.slice(0, closeAt));
  body.push(first);
  for (let j = start + 1; j < lines.length; j++) {
    const l = lines[j]!;
    const k = l.indexOf(quote);
    if (k >= 0) {
      body.push(l.slice(0, k));
      break;
    }
    body.push(l);
  }
  return clipPyDoc(body.join('\n'));
}

/** 声明正上方的 `#` 注释块（最多 2 段，与 JS leadingDoc 口径一致；空行即断） */
function pyCommentAbove(lines: string[], start: number): string {
  const parts: string[] = [];
  for (let j = start - 1; j >= 0; j--) {
    const t = lines[j]!.trim();
    if (!t || !t.startsWith('#')) break;
    parts.unshift(t.replace(/^#+\s?/, '').replace(/\s+$/, ''));
    if (parts.length >= 2) break;
  }
  return clipPyDoc(parts.join('\n'));
}

/** def/class 体第一条语句若是 docstring，取它（注释优先，注释没有才用 docstring） */
function pyBodyDoc(lines: string[], declIdx: number, declIndent: number): string {
  let j = declIdx + 1;
  while (j < lines.length && !lines[j]!.trim()) j++;
  if (j >= lines.length) return '';
  const raw = lines[j]!;
  const indent = raw.length - raw.trimStart().length;
  if (indent <= declIndent) return '';
  const t = raw.trim();
  const quote = t.startsWith('"""') ? '"""' : t.startsWith("'''") ? "'''" : '';
  return quote ? pyTripleText(lines, j, quote) : '';
}

function scanPython(text: string): PyScan {
  const lines = text.split(/\r?\n/);
  const lineAt = (pos: number): number => {
    let n = 0;
    for (let i = 0; i < pos && i < text.length; i++) if (text[i] === '\n') n++;
    return n;
  };
  // 多行字符串里的 `def ...` 不是声明：先把三引号块的行号算出，整段跳过
  const tripleLines = new Set<number>();
  const tripleRe = /"""[\s\S]*?"""|'''[\s\S]*?'''/g;
  for (let m = tripleRe.exec(text); m; m = tripleRe.exec(text)) {
    const s = lineAt(m.index);
    const e = lineAt(m.index + m[0].length);
    for (let i = s; i <= e; i++) tripleLines.add(i);
  }

  // 文件头注释 / 模块 docstring
  let headDoc = '';
  {
    let i = 0;
    while (i < lines.length && !lines[i]!.trim()) i++;
    while (i < lines.length && (lines[i]!.trim().startsWith('#!') || /^#.*coding[:=]/.test(lines[i]!.trim()))) i++;
    const comments: string[] = [];
    let j = i;
    while (j < lines.length && lines[j]!.trim().startsWith('#')) {
      comments.push(lines[j]!.trim().replace(/^#+\s?/, ''));
      j++;
    }
    if (comments.length) headDoc = clipPyDoc(comments.join('\n'));
    else if (j < lines.length && !tripleLines.has(j)) {
      const t = lines[j]!.trim();
      const quote = t.startsWith('"""') ? '"""' : t.startsWith("'''") ? "'''" : '';
      if (quote) headDoc = pyTripleText(lines, j, quote);
    }
  }

  const decls: PyDecl[] = [];
  const imports = new Set<string>();
  const classes: Array<{ name: string; indent: number }> = [];
  const funcIndents: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (tripleLines.has(i)) continue;
    const raw = lines[i]!;
    const t = raw.trim();
    if (!t || t.startsWith('#')) continue;
    const indent = raw.length - raw.trimStart().length;
    while (funcIndents.length && indent <= funcIndents[funcIndents.length - 1]!) funcIndents.pop();
    while (classes.length && indent <= classes[classes.length - 1]!.indent) classes.pop();

    if (indent === 0) {
      const fromM = /^from\s+([.\w]+)\s+import\b/.exec(t);
      if (fromM && !fromM[1]!.startsWith('__')) imports.add(fromM[1]!);
      const impM = /^import\s+(.+)$/.exec(t);
      if (impM) {
        for (const part of impM[1]!.split(',')) {
          const mod = part.trim().split(/\s+as\s+/i)[0]!.trim();
          if (mod && !mod.startsWith('__')) imports.add(mod);
        }
      }
    }

    const defM = /^(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/.exec(t);
    const clsM = /^class\s+([A-Za-z_]\w*)\s*(?:\(|:)/.exec(t);
    let name = '';
    let kind = '';
    let exported = false;
    if (defM) {
      const bare = defM[1]!;
      if (funcIndents.length) continue; // 函数里的嵌套函数不建元素
      const cls = classes[classes.length - 1];
      if (cls && indent > cls.indent) {
        name = `${cls.name}.${bare}`;
        kind = 'method';
      } else if (indent === 0) {
        name = bare;
        kind = 'function';
      } else {
        continue;
      }
      funcIndents.push(indent);
      exported = kind === 'function' && !bare.startsWith('_');
    } else if (clsM) {
      if (funcIndents.length || indent !== 0) continue;
      name = clsM[1]!;
      kind = 'class';
      classes.push({ name, indent });
      exported = !name.startsWith('_');
    } else if (indent === 0) {
      const asg = /^([A-Za-z_]\w*)\s*(?::[^=]+)?=/.exec(t);
      if (!asg) continue;
      if (/^(if|elif|else|for|while|try|except|finally|with|return|yield|import|from|raise|assert|del|global|nonlocal|lambda|pass|break|continue|async|await|match|case)\b/.test(t)) continue;
      name = asg[1]!;
      kind = 'const';
      exported = !name.startsWith('_');
    } else {
      continue;
    }
    const doc = pyCommentAbove(lines, i) || (kind === 'const' ? '' : pyBodyDoc(lines, i, indent));
    decls.push({ name, kind, line: i + 1, endLine: 0, signature: t.replace(/\s+/g, ' ').slice(0, 160), exported, doc });
  }
  decls.sort((a, b) => a.line - b.line);
  for (let i = 0; i < decls.length; i++) {
    decls[i]!.endLine = (decls[i + 1]?.line ?? lines.length + 1) - 1;
  }
  return {
    headDoc,
    decls,
    imports: [...imports].sort(),
    algorithms: decls.filter((d) => d.kind === 'function' || d.kind === 'method').map((d) => d.name),
    exports: decls
      .filter((d) => d.exported && d.kind !== 'method')
      .map((d) => ({ name: d.name, kind: d.kind, line: d.line, signature: d.signature })),
  };
}

export function extractProject(
  svc: ElementService,
  db: SqliteDatabase,
  projectName: string,
  root: string,
  opts: ExtractOptions = {},
): ExtractStats {
  const t0 = Date.now();
  const { files, truncated } = walk(root, opts.excludes ?? [], opts.maxFiles ?? 3000);
  const at = nowIso();

  // ---- 增量状态 ----
  const meta = db.prepare("SELECT value FROM meta WHERE key = 'extractor_version'").get() as { value: string } | undefined;
  const versionChanged = (meta?.value ?? '0') !== EXTRACTOR_VERSION;
  const full = !!opts.force || versionChanged;
  const stateRows = db.prepare('SELECT path, mtime, size, sha FROM sync_state').all() as Array<{
    path: string;
    mtime: number;
    size: number;
    sha: string | null;
  }>;
  const stateMap = new Map(stateRows.map((r) => [r.path, r]));

  // ---- 嵌套项目 ----
  const nested = nestedProjects(db, path.normalize(root));
  const nestedInFiles = new Set<string>();

  const modules = new Map<string, ModAgg>();
  const skippedByModule = new Set<string>();
  const symbols: SymAgg[] = [];
  const fileModules = new Map<string, string>();
  const importsByModule = new Map<string, Set<string>>();
  /** Python：模块键 → 原始 import 名；持久化阶段再解析成本项目模块并连 imports 边 */
  const pyImportsByModule = new Map<string, Set<string>>();
  /** v4：文件 → { 本地名 → { spec, name } }（命名导入；跨文件 calls 只认显式导入） */
  const importedByFile = new Map<string, Map<string, { spec: string; name: string }>>();
  const currentAbs = new Set<string>();
  const syncWrites: Array<{ abs: string; mtime: number; size: number; sha: string }> = [];
  /** v5（约束 P0）：`file#name` → 该符号内的约束点（只做单符号形态识别，不猜跨文件契约） */
  const constraintHits = new Map<string, ConstraintHit[]>();
  /** 模型扫描 v0：flag 组／读点／classList 写点／CSS 类选择器／DOM 搬移（文件循环里收集，循环后合成 zone） */
  const modelGroups: Parameters<typeof buildModelZones>[0]['groups'] = [];
  const modelReads: Parameters<typeof buildModelZones>[0]['reads'] = [];
  const modelClassWrites: Parameters<typeof buildModelZones>[0]['classWrites'] = [];
  const modelCssClasses: Parameters<typeof buildModelZones>[0]['cssClasses'] = [];
  const modelDomQueries: Parameters<typeof buildModelZones>[0]['domQueries'] = [];
  const modelDomAppends: Parameters<typeof buildModelZones>[0]['domAppends'] = [];
  const modelDomClears: Parameters<typeof buildModelZones>[0]['domClears'] = [];
  const modelDomEarly: Parameters<typeof buildModelZones>[0]['domEarly'] = [];
  const modelKeySymbols: string[] = [];
  const modelDualWrites: Parameters<typeof buildModelZones>[0]['dualWrites'] = [];
  const modelStorageWrites: Parameters<typeof buildModelZones>[0]['storageWrites'] = [];
  const modelEventHandlers: Parameters<typeof buildModelZones>[0]['eventHandlers'] = [];
  const modelGuards: Parameters<typeof buildModelZones>[0]['guards'] = [];
  const modelIdentReads: Parameters<typeof buildModelZones>[0]['identReads'] = [];
  const modelSorts: Parameters<typeof buildModelZones>[0]['sorts'] = [];
  const modelConsumes: Parameters<typeof buildModelZones>[0]['consumes'] = [];
  const modelCacheHits: Parameters<typeof buildModelZones>[0]['cacheHits'] = [];
  const modelCacheStores: Parameters<typeof buildModelZones>[0]['cacheStores'] = [];
  const modelKeyUses: Parameters<typeof buildModelZones>[0]['keyUses'] = [];
  const modelKeyBuilders: Parameters<typeof buildModelZones>[0]['keyBuilders'] = [];
  const modelDisposers: Parameters<typeof buildModelZones>[0]['disposers'] = [];
  /** P1：测试文件正文（用于"这条约束有没有测试盯着"的轻量匹配） */
  const testTexts: Array<{ rel: string; lines: string[] }> = [];
  /** P1：本次落成的约束（eid＋符号名＋原文），测试匹配的输入 */
  const createdConstraints: Array<{ eid: number; file: string; sym: string; kind: string; statement: string }> = [];
  /** P5：符号级测试引用（给"契约不满足"判断能否被测试证实/证伪） */
  const createdSymbols: Array<{ eid: number; name: string; file: string }> = [];
  const scanFileConstraints = (relFile: string, srcText: string): void => {
    const ls = srcText.split('\n');
    const fileSyms = symbols.filter((s) => s.file === relFile);
    for (const s of fileSyms) {
      for (const h of scanConstraints({ line: s.line, endLine: s.endLine, doc: s.doc, lines: ls })) {
        // 同一行会被外层（class）与内层（method）都扫到：只认**最内层**符号，否则约束会挂到类上
        const innermost = fileSyms
          .filter((o) => o.line <= h.line && h.line <= (o.endLine || o.line))
          .sort((a, b) => a.endLine - a.line - (b.endLine - b.line))[0];
        const owner = innermost ?? s;
        const key = `${owner.file}#${owner.name}`;
        if (!constraintHits.has(key)) constraintHits.set(key, []);
        const arr = constraintHits.get(key)!;
        if (!arr.some((x) => x.kind === h.kind && x.line === h.line)) arr.push(h);
      }
    }
  };
  let parsed = 0;
  let skipped = 0;
  let nestedSkipped = 0;
  let parseFailed = 0;

  const modOf = (relFile: string): string => {
    // Python：根目录的 .py 一个文件一个模块（Python 的模块就是文件），
    // 子目录仍按目录聚合（与 JS 同口径，也避免 data/ 这类运行时目录突然多出卡片）。
    if (PY_EXTS.has(path.posix.extname(relFile).toLowerCase())) {
      const dir = path.posix.dirname(relFile);
      if (dir !== '.') return dir;
      const base = path.posix.basename(relFile);
      return base === '__init__.py' ? '.' : relFile.replace(/\.py$/i, '');
    }
    const d = path.posix.dirname(relFile);
    return d === '.' ? '.' : d;
  };

  for (const fullPath of files) {
    const abs = path.normalize(fullPath);
    // 跳过已登记子项目
    const nestedHit = nested.find((n) => abs.startsWith(n.abs + path.sep));
    if (nestedHit) {
      nestedSkipped++;
      nestedInFiles.add(nestedHit.name);
      continue;
    }
    currentAbs.add(abs);
    const rel = path.relative(root, fullPath).replace(/\\/g, '/');
    const mod = modOf(rel);
    fileModules.set(rel, mod);

    let st: { mtimeMs: number; size: number };
    try {
      const s = statSync(fullPath);
      st = { mtimeMs: Math.floor(s.mtimeMs), size: s.size };
    } catch {
      continue;
    }
    const known = stateMap.get(abs);
    if (!full && known && known.mtime === st.mtimeMs && known.size === st.size) {
      skipped++;
      skippedByModule.add(mod);
      continue;
    }

    const text = readFileSync(fullPath, 'utf8');
    // P1：测试文件正文留一份（上限 80 个文件；fixture 是样本不是测试，排除）
    if (
      testTexts.length < 80 &&
      !/(^|\/)fixture/.test(rel) &&
      (/(^|\/)(test|tests|__tests__)\//.test(rel) || /\.(test|spec)\.[cm]?[jt]sx?$/.test(rel))
    ) {
      testTexts.push({ rel, lines: text.split('\n') });
    }
    const sha = createHash('sha1').update(text).digest('hex');
    if (!full && known && known.sha === sha) {
      // mtime 变了但内容没变
      syncWrites.push({ abs, mtime: st.mtimeMs, size: st.size, sha });
      skipped++;
      skippedByModule.add(mod);
      continue;
    }

    parsed++;
    if (!modules.has(mod)) modules.set(mod, { exports: [], files: [], deps: new Set(), algorithms: [], headDocs: [] });
    const agg = modules.get(mod)!;
    agg.files.push(rel);

    // Python：行级抽取，走独立分支（不进 TS AST、不建 calls/终点边）
    if (PY_EXTS.has(path.extname(rel).toLowerCase())) {
      const py = scanPython(text);
      if (py.headDoc) agg.headDocs.push({ file: rel, doc: py.headDoc });
      agg.algorithms.push(...py.algorithms);
      agg.exports.push(...py.exports);
      if (py.imports.length) {
        if (!pyImportsByModule.has(mod)) pyImportsByModule.set(mod, new Set());
        for (const n of py.imports) {
          pyImportsByModule.get(mod)!.add(n);
          agg.deps.add(n);
        }
      }
      for (const d of py.decls) {
        symbols.push({
          module: mod,
          name: d.name,
          kind: d.kind,
          line: d.line,
          endLine: d.endLine,
          signature: d.signature,
          exported: d.exported,
          file: rel,
          doc: d.doc,
          calls: [],
          reads: [],
          sinks: [],
          triggers: [],
        });
      }
      syncWrites.push({ abs, mtime: st.mtimeMs, size: st.size, sha });
      scanFileConstraints(rel, text);
      continue;
    }

    // html：只取内嵌 script。行号与源文件一一对齐，所以 code_locations 直接指回 html 原行，
    // 2D 页不必拆成两个文件——动产品结构去迁就可观测性，是本末倒置。
    const isHtml = /\.html?$/i.test(rel);
    let code = text;
    if (isHtml) {
      const inl = inlineScriptFrom(text);
      if (!inl.found) {
        syncWrites.push({ abs, mtime: st.mtimeMs, size: st.size, sha });
        continue; // 纯静态页没有脚本，登记文件但不解析
      }
      code = inl.code;
    }
    const headDoc = fileHeadDoc(code);
    if (headDoc) agg.headDocs.push({ file: rel, doc: headDoc });

    const kind = rel.endsWith('.tsx')
      ? ts.ScriptKind.TSX
      : rel.endsWith('.ts') || rel.endsWith('.mts')
        ? ts.ScriptKind.TS
        : ts.ScriptKind.JS;
    const sf = ts.createSourceFile(rel, code, ts.ScriptTarget.Latest, true, kind);
    if (parseErrorCount(sf) > 0) {
      // 解析失败就跳过这个文件：增量功能绝不能把整次抽取带崩（html 里嵌 JS 的边角写法不少）
      parseFailed++;
      syncWrites.push({ abs, mtime: st.mtimeMs, size: st.size, sha });
      continue;
    }
    const mutable = topMutableNames(sf);
    const fileSymNames: string[] = [];
    const symNodes: Array<{ name: string; node: ts.Node }> = [];

    const addImport = (spec: string): void => {
      if (!spec.startsWith('.')) return;
      agg.deps.add(spec);
      if (!importsByModule.has(mod)) importsByModule.set(mod, new Set());
      importsByModule.get(mod)!.add(spec);
    };

    /** 统一入口：保留各处原有 signature 生成方式，字段值一字不变（不因重构而改写既有数据） */
    const addSym = (name: string, k: string, node: ts.Node, exported: boolean, sigText: string): void => {
      symbols.push({
        module: mod,
        name,
        kind: k,
        line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1,
        endLine: sf.getLineAndCharacterOfPosition(node.getEnd()).line + 1,
        signature: sigText,
        exported,
        file: rel,
        doc: leadingDoc(sf, code, node),
        calls: [],
        reads: [],
        sinks: [],
        triggers: [],
      });
      fileSymNames.push(name);
      symNodes.push({ name, node });
    };

    // v4：命名导入（显式 import 才连跨文件 calls；默认导入/namespace 本阶段不做）
    const imported = new Map<string, { spec: string; name: string }>();
    for (const stmt of sf.statements) {
      if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
        addImport(stmt.moduleSpecifier.text);
        // 只认相对源码导入：外部包无法解析（不计 crossUnresolved）；dist 是构建产物，也不算源缺口
        const specText = stmt.moduleSpecifier.text;
        const isSource = specText.startsWith('.') && !/(^|\/)dist\//.test(specText);
        const clause = stmt.importClause;
        if (isSource && clause && !clause.isTypeOnly && clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
          for (const el of clause.namedBindings.elements) {
            if (el.isTypeOnly) continue;
            const localName = el.name.text;
            const targetName = (el.propertyName ?? el.name).text;
            imported.set(localName, { spec: stmt.moduleSpecifier.text, name: targetName });
          }
        }
        continue;
      }
      if (ts.isExpressionStatement(stmt) && ts.isCallExpression(stmt.expression)) {
        const call = stmt.expression;
        if (call.arguments.length && ts.isStringLiteral(call.arguments[0]!) && call.expression.getText() === 'require') {
          addImport(call.arguments[0]!.text);
        }
      }
      const line = sf.getLineAndCharacterOfPosition(stmt.getStart(sf)).line + 1;
      if (ts.isFunctionDeclaration(stmt) && stmt.name) {
        const name = stmt.name.text;
        const exported = hasExport(stmt);
        agg.algorithms.push(name);
        if (exported) agg.exports.push({ name, kind: 'function', line, signature: sig(stmt) });
        addSym(name, 'function', stmt, exported, sig(stmt));
      } else if (ts.isClassDeclaration(stmt) && stmt.name) {
        const name = stmt.name.text;
        const exported = hasExport(stmt);
        if (exported) agg.exports.push({ name, kind: 'class', line, signature: `class ${name}` });
        addSym(name, 'class', stmt, exported, `class ${name}`);
        for (const m of stmt.members) {
          if (ts.isMethodDeclaration(m) && m.name && ts.isIdentifier(m.name)) {
            addSym(`${name}.${m.name.text}`, 'method', m, false, sig(m));
          }
        }
      } else if (ts.isInterfaceDeclaration(stmt)) {
        const name = stmt.name.text;
        if (hasExport(stmt)) agg.exports.push({ name, kind: 'interface', line, signature: `interface ${name}` });
        addSym(name, 'interface', stmt, hasExport(stmt), `interface ${name}`);
      } else if (ts.isTypeAliasDeclaration(stmt)) {
        const name = stmt.name.text;
        if (hasExport(stmt)) agg.exports.push({ name, kind: 'type', line, signature: `type ${name}` });
        addSym(name, 'type', stmt, hasExport(stmt), `type ${name}`);
      } else if (ts.isEnumDeclaration(stmt)) {
        const name = stmt.name.text;
        if (hasExport(stmt)) agg.exports.push({ name, kind: 'enum', line, signature: `enum ${name}` });
        addSym(name, 'enum', stmt, hasExport(stmt), `enum ${name}`);
      } else if (ts.isVariableStatement(stmt)) {
        for (const d of stmt.declarationList.declarations) {
          if (!ts.isIdentifier(d.name)) continue;
          const name = d.name.text;
          const exported = hasExport(stmt);
          if (exported) agg.exports.push({ name, kind: 'const', line, signature: sig(d) });
          addSym(name, 'const', stmt, exported, sig(d));
        }
      }
    }

    // 第二遍：本文件符号名表齐了，才能算"谁调谁／写到哪个终点"
    const local = new Set(fileSymNames);
    // 导入名也当作可调用的本地名（否则 scanScope 会把跨文件调用丢掉）；建边时再按 import 表判定
    const scanLocal = new Set([...local, ...imported.keys()]);
    // 项目级**数据**绑定＝顶层 const/let/var 减去函数/类符号：读它们＝在动同一份数据（值聚焦用）
    // 2026-10-24 修：原来传 `local`（全部符号）会把 `const POS = {}` 也当函数符号减掉，
    // 导致 POS/ANCHOR 这类共享容器永远进不了 reads——M10 双写/镜像正是靠它找对端。
    const fnNames = new Set(
      symbols
        .filter((s) => s.file === rel && (s.kind === 'function' || s.kind === 'method' || s.kind === 'class'))
        .map((s) => s.name),
    );
    const dataNames = topDataNames(sf, fnNames);
    for (const { name, node } of symNodes) {
      const s = symbols.find((x) => x.file === rel && x.name === name);
      if (!s) continue;
      const scan = scanScope(node, sf, scanLocal, mutable, dataNames);
      s.calls = scan.calls.filter((c) => c !== name);
      s.reads = scan.reads;
      s.sinks = scan.sinks;
      s.triggers = scan.triggers;
    }
    // 约束点：必须在 sinks 算出之后（materialize 规则要看"它是否真的写出去"）
    scanFileConstraints(rel, text);
    // 模型扫描 v0：同一遍 AST 里顺手收集 flag 组/读点/classList/CSS（不额外解析）
    const facts = collectModelFacts({
      file: rel,
      sf,
      symbols: symbols.filter((s) => s.file === rel),
      mutable,
      dataNames,
      html: isHtml ? text : undefined,
    });
    modelGroups.push(...facts.groups);
    modelReads.push(...facts.reads);
    modelClassWrites.push(...facts.classWrites);
    modelCssClasses.push(...facts.cssClasses);
    modelDomQueries.push(...facts.domQueries);
    modelDomAppends.push(...facts.domAppends);
    modelDomClears.push(...facts.domClears);
    modelDomEarly.push(...facts.domEarly);
    modelKeySymbols.push(...facts.keySymbols);
    modelDualWrites.push(...facts.dualWrites);
    modelStorageWrites.push(...facts.storageWrites);
    modelEventHandlers.push(...facts.eventHandlers);
    modelGuards.push(...facts.guards);
    modelIdentReads.push(...facts.identReads);
    modelSorts.push(...facts.sorts);
    modelConsumes.push(...facts.consumes);
    modelCacheHits.push(...facts.cacheHits);
    modelCacheStores.push(...facts.cacheStores);
    modelKeyUses.push(...facts.keyUses);
    modelKeyBuilders.push(...facts.keyBuilders);
    modelDisposers.push(...facts.disposers);
    // 顶层脚本里的事件注册与写动作（不属于任何符号）：汇到一个 `@top` 节点上。
    // 没有它，"click → saveAnchor" 这类链的上游无处可挂，反向可达只剩终点自己，会被"单点不成链"丢掉
    // （2026-10-23 实测：拆分后的锚点链就是这么消失的）。只当真有顶层注册或顶层终点时才建，
    // 不给每个文件平白塞一个符号。
    const topTriggers: SymAgg['triggers'] = [];
    const topSinks: Sink[] = [];
    for (const stmt of sf.statements) {
      if (
        ts.isFunctionDeclaration(stmt) ||
        ts.isClassDeclaration(stmt) ||
        ts.isVariableStatement(stmt) ||
        ts.isInterfaceDeclaration(stmt) ||
        ts.isTypeAliasDeclaration(stmt) ||
        ts.isEnumDeclaration(stmt)
      ) {
        continue;
      }
      const scan = scanScope(stmt, sf, scanLocal, mutable, dataNames);
      topTriggers.push(...scan.triggers);
      topSinks.push(...scan.sinks);
    }
    if (topTriggers.length || topSinks.length) {
      const last = sf.statements.length ? sf.statements[sf.statements.length - 1] : undefined;
      symbols.push({
        module: mod,
        name: '@top',
        kind: 'top-level',
        line: 1,
        endLine: last ? sf.getLineAndCharacterOfPosition(last.getEnd()).line + 1 : 1,
        signature: `top-level statements (${agg.files.length} 个文件里的脚本级注册与写动作)`,
        exported: false,
        file: rel,
        doc: '',
        calls: [],
        reads: [],
        sinks: topSinks.sort((a, b) => a.line - b.line),
        triggers: topTriggers,
      });
    }
    if (imported.size) importedByFile.set(rel, imported);
    syncWrites.push({ abs, mtime: st.mtimeMs, size: st.size, sha });
  }

  // ---- 模型扫描 v0：全项目读完才合成 zone（读者可能跨文件） ----
  // 这里只算"范围"；是否值得建元素/上图留到消费侧决定，避免模型一上线就撑爆图。
  const modelZones = buildModelZones({
    groups: modelGroups,
    reads: modelReads,
    classWrites: modelClassWrites,
    cssClasses: modelCssClasses,
    domQueries: modelDomQueries,
    domAppends: modelDomAppends,
    domClears: modelDomClears,
    domEarly: modelDomEarly,
    keySymbols: modelKeySymbols,
    dualWrites: modelDualWrites,
    storageWrites: modelStorageWrites,
    eventHandlers: modelEventHandlers,
    guards: modelGuards,
    identReads: modelIdentReads,
    sorts: modelSorts,
    consumes: modelConsumes,
    cacheHits: modelCacheHits,
    cacheStores: modelCacheStores,
    keyUses: modelKeyUses,
    keyBuilders: modelKeyBuilders,
    disposers: modelDisposers,
  });
  const zonesBySym = groupZonesBySymbol(modelZones);

  // ---- 持久化 ----
  let edges = 0;
  const anchorIndex = constraintAnchors(db);
  // 编号回链＝候选（status='pending'），不是事实。
  // 实测两轮自我指涉：说明"表格里的 D1 是示例"的注释自己命中 D1、说明"（P3）不该连边"的注释自己连上了 P3——
  // 形态规则能把 6 假压到 3，但"提到编号"与"遵循编号"的差别是语义，静态匹配判不了，别装作判得了。
  // pending 的下游行为：impact/code_map 只读 active（不污染改代码时的判断）；
  // 人在 UI 里对同一对 (src,dst,kind) 点一次连线即转 active（elements.ts 的 link 带 status='active'），即确认动作。
  const linkIns = db.prepare(
    `INSERT OR IGNORE INTO relations (src, dst, kind, provenance, status, created_at) VALUES (?, ?, 'references', 'auto', 'pending', ?)`,
  );
  let docSymbols = 0;
  let docModules = 0;
  let docLinks = 0;
  /** v5：本次落成的约束点元素数（符号×kind 去重后） */
  let constraints = 0;
  /** v5：本次见到的约束 ref（全量跑时用来把消失的标 missing——同链的规矩，增量跑没资格判消失） */
  const seenConstraintRefs = new Set<string>();
  const anchorMiss = new Map<string, number>();
  /** 符号 key（`file#name`）→ E-号，建 calls/triggers 边与链成员都要用 */
  const symEid = new Map<string, number>();
  /** 链位移对比：重扫前每条链的成员集合＋互斥组（行号漂移不算变化；组成员变了才算） */
  const prevFlowSign = new Map<string, { mem: string; grp: string }>();
  for (const row of db
    .prepare(
      `SELECT e.ref, m.value mv, g.value gv FROM elements e
       JOIN element_fields m ON m.eid = e.eid AND m.key = 'members'
       LEFT JOIN element_fields g ON g.eid = e.eid AND g.key = 'state_group'
       WHERE e.ref LIKE ? AND e.deleted_at IS NULL`,
    )
    .all(`${projectName}:flow:%`) as Array<{ ref: string; mv: string; gv: string | null }>) {
    prevFlowSign.set(row.ref, { mem: memberHash(row.mv), grp: groupHash(row.gv) });
  }
  const project = svc.upsert({
    type: 'project',
    ref: `project:${projectName}`,
    name: projectName,
    summary: `代码项目（root=${root}）`,
    authorKind: 'agent',
    origin: 'extract',
    protectHuman: true,
    fields: { root: { value: root } },
  });
  const projectEid = project.ok ? project.data.eid : null;
  // elements.project_id 指向 scopes 下的 projects 行（不是项目元素的 E-号）
  const projectRow = db.prepare('SELECT id FROM projects WHERE name = ? ORDER BY id LIMIT 1').get(projectName) as
    | { id: number }
    | undefined;
  const projectRowId = projectRow?.id ?? null;
  if (projectRowId && projectEid) {
    db.prepare('UPDATE elements SET project_id = ? WHERE eid = ?').run(projectRowId, projectEid);
  }

  const moduleEid = new Map<string, number>();
  const touchedModules = new Set<string>([...modules.keys()]);
  for (const mod of [...touchedModules].sort()) {
    const agg = modules.get(mod)!;
    const partial = skippedByModule.has(mod);
    agg.exports.sort((a, b) => a.line - b.line || a.name.localeCompare(b.name));
    const r = svc.upsert({
      type: 'code_module',
      // 2026-10-22 修：ref 必须带项目名——模块名（如 test/lib）在别的项目里会撞车，
      // 撞了就把人家的元素改到本项目的 project_id 上（实测 module:test 被抢）
      ref: `${projectName}:module:${mod}`,
      name: mod,
      summary: partial
        ? `${mod === '.' ? '根目录' : mod} · 部分文件本次未解析（增量跳过）`
        : `${mod === '.' ? '根目录' : mod} · ${agg.files.length} 文件 · ${agg.exports.length} 导出`,
      authorKind: 'agent',
      origin: 'extract',
      protectHuman: true,
      fields: partial
        ? {}
        : {
            interface: { value: { exports: agg.exports }, evidence: [{ kind: 'file', path: agg.files[0] ?? mod, lines: '1-1' }] },
            internals: { value: { algorithms: [...new Set(agg.algorithms)].sort(), state: [], data: [] } },
            deps: { value: { imports: [...agg.deps].sort() } },
            files: { value: agg.files.sort() },
            ...(agg.headDocs.length
              ? {
                  head_doc: {
                    value: {
                      doc: agg.headDocs[0]!.doc,
                      from: agg.headDocs[0]!.file,
                      files_with_head_doc: agg.headDocs.length,
                    },
                    evidence: [{ kind: 'file' as const, path: agg.headDocs[0]!.file, lines: '1' }],
                  },
                }
              : {}),
          },
    });
    if (!r.ok) continue;
    moduleEid.set(mod, r.data.eid);
    if (projectRowId) db.prepare('UPDATE elements SET project_id = ? WHERE eid = ?').run(projectRowId, r.data.eid);
    if (projectEid) {
      db.prepare(
        `INSERT OR IGNORE INTO relations (src, dst, kind, provenance, status, created_at) VALUES (?, ?, 'contains', 'auto', 'active', ?)`,
      ).run(projectEid, r.data.eid, at);
      edges++;
    }
    const modDoc = agg.headDocs[0]?.doc ?? '';
    if (modDoc) {
      docModules++;
      collectMiss(modDoc, anchorIndex, anchorMiss);
      for (const token of anchorsIn(modDoc, anchorIndex)) {
        if (linkIns.run(r.data.eid, anchorIndex.get(token)!, at).changes > 0) docLinks++;
      }
    }
  }

  /**
   * v29（2026-12-11）：body_hash —— 函数体切片哈希。
   * 原来这里写死 `NULL`（实测 7887 条全空），导致"整块搬函数"只能被看成 删一个 + 加一个。
   * 拿不到正文/区间不成立时不编：返回 null；`w:` 前缀＝只能哈希单行（弱证据），
   * 消费方（core/logic-diff）对弱哈希禁用"移动"判定。
   * 按文件缓存正文，避免每个符号读一次盘。
   */
  const bodyLines = new Map<string, string[]>();
  const bodyHashOf = (file: string, startLine: number, endLine: number): string | null => {
    let lines = bodyLines.get(file);
    if (!lines) {
      try {
        lines = readFileSync(path.join(root, file), 'utf8').split(/\r?\n/);
      } catch {
        lines = [];
      }
      bodyLines.set(file, lines);
    }
    if (!lines.length || startLine < 1) return null;
    const from = startLine - 1;
    const to = Math.max(from + 1, Math.min(lines.length, endLine));
    const body = lines.slice(from, to).join('\n');
    if (!body.trim()) return null;
    const h = createHash('sha1').update(body).digest('hex').slice(0, 16);
    return endLine > startLine ? h : `w:${h}`;
  };

  for (const s of symbols.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.name.localeCompare(b.name))) {
    const zs = zonesBySym.get(`${s.file}#${s.name}`);
    const r = svc.upsert({
      type: 'code_symbol',
      // 同上：符号 ref 也要带项目名（两个项目都有 lib/logic.js 时不会互相覆盖）
      ref: `${projectName}:symbol:${s.file}#${s.name}`,
      name: s.name,
      summary: `${s.kind} @ ${s.file}:${s.line}`,
      authorKind: 'agent',
      origin: 'extract',
      protectHuman: true,
      fields: {
        kind: { value: s.kind },
        signature: { value: s.signature },
        exported: { value: s.exported },
        file: { value: s.file },
        line: { value: s.line },
        // v3 新增字段；end_line 一直是真值（原来 code_locations.end_line＝start_line，体范围未知）
        end_line: { value: s.endLine },
        ...(s.calls.length ? { calls: { value: s.calls } } : {}),
        ...(s.reads.length ? { reads: { value: s.reads } } : {}),
        ...(s.sinks.length ? { sinks: { value: s.sinks } } : {}),
        // v6（模型扫描 v0）：这个符号所在的"共享值范围"（写者/读者都挂同一份）
        ...(zs?.length
          ? {
              model_zones: {
                value: zs,
                evidence: zs
                  .flatMap((z) => z.sites.slice(0, 4))
                  .map((x) => ({ kind: 'file' as const, path: x.file, lines: String(x.line) })),
              },
            }
          : {}),
        // 档 2：注释原文（有才有，空值不建字段——"没写理由"要能和"没抽到"区分开）
        ...(s.doc ? { doc: { value: s.doc, evidence: [{ kind: 'file' as const, path: s.file, lines: String(s.line) }] } } : {}),
      },
    });
    if (!r.ok) continue;
    symEid.set(`${s.file}#${s.name}`, r.data.eid);
    createdSymbols.push({ eid: r.data.eid, name: s.name, file: s.file });
    // 派生字段不粘着：这个符号不再落在任何 zone 里时，清掉旧的模型范围（人改过的保留）
    if (!zs?.length) {
      db.prepare("DELETE FROM element_fields WHERE eid = ? AND key = 'model_zones' AND state = 'ai_draft'").run(r.data.eid);
    }
    if (projectRowId) db.prepare('UPDATE elements SET project_id = ? WHERE eid = ?').run(projectRowId, r.data.eid);
    const me = moduleEid.get(s.module);
    if (me) {
      db.prepare(
        `INSERT OR IGNORE INTO relations (src, dst, kind, provenance, status, created_at) VALUES (?, ?, 'contains', 'auto', 'active', ?)`,
      ).run(me, r.data.eid, at);
      edges++;
    }
    db.prepare(
      `INSERT OR REPLACE INTO code_locations (eid, path, lang, start_line, end_line, body_hash, module_eid, indexed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(r.data.eid, s.file, langOf(s.file), s.line, s.endLine, bodyHashOf(s.file, s.line, s.endLine), me ?? null, at);
    if (s.doc) {
      docSymbols++;
      collectMiss(s.doc, anchorIndex, anchorMiss);
      for (const token of anchorsIn(s.doc, anchorIndex)) {
        if (linkIns.run(r.data.eid, anchorIndex.get(token)!, at).changes > 0) docLinks++;
      }
    }
    // ---- v5（约束 P0）：约束点 → `constraint` 元素（ref 只带 符号×slot，不带行号 ⇒ 行漂移不产生孤儿） ----
    // POLICY（注释里的"为什么"）一个符号可以有多条：slot 用 statement 短哈希，改文案＝换一条，不会互相覆盖
    const perKind = new Map<string, ConstraintHit>();
    const slotOf = (h: ConstraintHit): string =>
      h.kind === 'POLICY' ? `POLICY-${createHash('sha1').update(h.statement).digest('hex').slice(0, 8)}` : h.kind;
    for (const h of constraintHits.get(`${s.file}#${s.name}`) ?? []) if (!perKind.has(slotOf(h))) perKind.set(slotOf(h), h);
    for (const h of perKind.values()) {
      // materialize 规则（防元素爆炸）：有原文（注释）／形态即结论（exact）／真的写出去（sinks）／本身有注释
      if (!(h.basis === 'comment' || h.confidence === 'exact' || s.sinks.length > 0 || !!s.doc)) continue;
      // 类型声明里的 `expectedVersion?: number` 是形状不是约束（首跑实测假点最多的一类）
      if (h.basis === 'code' && (s.kind === 'interface' || s.kind === 'type')) continue;
      const slot = slotOf(h);
      const cRef = `${projectName}:constraint:${slot}:${s.file}#${s.name}`;
      const cr = svc.upsert({
        type: 'constraint',
        ref: cRef,
        name: `${h.kind} · ${s.name}`,
        summary: `${h.statement} @ ${s.file}:${h.line}`,
        authorKind: 'agent',
        origin: 'extract',
        protectHuman: true,
        fields: {
          kind: { value: h.kind },
          statement: { value: h.statement },
          site: { value: `${s.file}:${h.line}`, evidence: [{ kind: 'file', path: s.file, lines: String(h.line) }] },
          confidence: { value: h.confidence },
          basis: { value: h.basis },
          // L2：自动分析出来的只是二级建议；L1（真实 bug 修复）由 bugfix_record 写入，抽取不碰
          tier: { value: 'auto' },
          ...(h.probe ? { probe: { value: h.probe } } : {}),
          ...(h.contract ? { contract: { value: h.contract } } : {}),
          symbol: { value: s.name },
          symbol_eid: { value: r.data.eid },
        },
      });
      if (!cr.ok) continue;
      constraints++;
      seenConstraintRefs.add(cRef);
      createdConstraints.push({ eid: cr.data.eid, file: s.file, sym: s.name, kind: h.kind, statement: h.statement });
      if (projectRowId) db.prepare('UPDATE elements SET project_id = ? WHERE eid = ?').run(projectRowId, cr.data.eid);
      // references 而不是 guards：guards 是语义边（只允许 manual，D18），代码里看到的约束是抽取事实
      db.prepare(
        `INSERT OR IGNORE INTO relations (src, dst, kind, provenance, status, created_at) VALUES (?, ?, 'references', 'auto', 'active', ?)`,
      ).run(cr.data.eid, r.data.eid, at);
    }
  }

  // ---- v5（约束 P0）：全量跑时，没再出现的约束点标 missing（与链同一条规矩：增量跑没资格判消失） ----
  if (full) {
    const old = db
      .prepare(`SELECT eid, ref FROM elements WHERE type = 'constraint' AND deleted_at IS NULL AND ref LIKE ?`)
      .all(`${projectName}:constraint:%`) as Array<{ eid: number; ref: string }>;
    for (const r of old) {
      // 声明出来的约束（ref 带 :declared:）是 AI 的**意图**，不是抽取事实——全量抽取必须跳过它，否则每次重抽都会把声明判成消失
      // L1 事故（:bugfix:）与 L2 推断候选（:infer:）同样是人工/推断事实，不因重抽消失
      if (r.ref.includes(':declared:') || r.ref.includes(':bugfix:') || r.ref.includes(':infer:')) continue;
      if (!seenConstraintRefs.has(r.ref)) {
        db.prepare("UPDATE elements SET state = 'missing', updated_at = ? WHERE eid = ?").run(at, r.eid);
      }
    }
  }

  // ---- P1/P3-2：测试覆盖（引用）＋ 断言级覆盖（verified_by 的坐实）----
  // 判据：测试文件里出现 ①该符号名 ②约束原文里的特征字面量；命中行附近有断言 → tests_assert。
  if (testTexts.length && createdConstraints.length) {
    const esc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const STOP = new Set(['null', 'true', 'false', 'const', 'input', 'value', 'string', 'number', 'return']);
    const ASSERT_RX = /assert\.|assert\(|expect\(|deepEqual|deepStrictEqual|strictEqual|\.toBe\(|\.toEqual\(/;
    /** ORDER 断言还要看到顺序信号，否则"断言了长度/存在"会被误当"验证了顺序" */
    const ORDER_ASSERT_RX = /\[0\]|slice\(|sort|localeCompare|顺序|排序|deepEqual|toEqual/;
    for (const cc of createdConstraints) {
      const nameSeg = cc.sym.includes('.') ? cc.sym.split('.').pop()! : cc.sym;
      const tokens = new Set<string>([nameSeg]);
      for (const m of cc.statement.matchAll(/[A-Za-z_$][\w$.:-]{3,}/g)) {
        if (tokens.size >= 6) break;
        const raw = m[0];
        const parts = raw.split(/[.:]/).filter(Boolean);
        const last = parts[parts.length - 1] ?? raw;
        for (const t of [raw, last]) {
          if (t.length >= 5 && !STOP.has(t.toLowerCase())) tokens.add(t);
        }
      }
      const hits: string[] = [];
      for (const tf of testTexts) {
        if (tf.rel === cc.file) continue;
        const idx = tf.lines.findIndex((l) =>
          [...tokens].some((t) => (t.length >= 6 ? l.includes(t) : new RegExp(`\\b${esc(t)}\\b`).test(l))),
        );
        if (idx >= 0) {
          hits.push(`${tf.rel}:${idx + 1}`);
          if (hits.length >= 2) break;
        }
      }
      // P3-2：区分"仅引用"与"断言级覆盖"——命中行（或相邻两行）里有断言，才算 tests_assert；
      // ORDER 类还要求断言附近出现顺序信号（[0]/slice/sort/deepEqual），避免"断言了长度"被当成"验证了顺序"
      const asserted: string[] = [];
      for (const hit of hits) {
        const [rel, lnStr] = hit.split(':');
        const tf = testTexts.find((t) => t.rel === rel);
        const ln = Number(lnStr) || 0;
        if (!tf || ln <= 0) continue;
        const near = [tf.lines[ln - 1] ?? '', tf.lines[ln] ?? '', tf.lines[ln - 2] ?? ''].join('\n');
        if (!ASSERT_RX.test(near)) continue;
        if (cc.kind === 'ORDER' && !ORDER_ASSERT_RX.test(near)) continue;
        asserted.push(hit);
      }
      svc.upsert({
        eid: cc.eid,
        authorKind: 'agent',
        origin: 'extract',
        protectHuman: true,
        fields: { tests: { value: hits }, ...(asserted.length ? { tests_assert: { value: asserted } } : {}) },
      });
    }
  }

  // ---- P5：符号级测试引用（"这条规则被测试盯着吗"→"这个函数被测试跑过吗"）----
  // 判据与约束同一套：测试文件里出现符号名（词边界），命中行邻域有断言 → tests_assert。
  if (testTexts.length && createdSymbols.length) {
    const ASSERT_RX = /assert\.|assert\(|expect\(|deepEqual|deepStrictEqual|strictEqual|\.toBe\(|\.toEqual\(/;
    const esc2 = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    for (const sym of createdSymbols) {
      if (sym.name.length < 3) continue;
      const nameRx = new RegExp(`\\b${esc2(sym.name)}\\b`);
      const hits: string[] = [];
      for (const tf of testTexts) {
        if (tf.rel === sym.file) continue;
        const idx = tf.lines.findIndex((l) => nameRx.test(l));
        if (idx >= 0) {
          hits.push(`${tf.rel}:${idx + 1}`);
          if (hits.length >= 2) break;
        }
      }
      if (!hits.length) continue;
      const asserted = hits.filter((hit) => {
        const [rel, lnStr] = hit.split(':');
        const tf = testTexts.find((t) => t.rel === rel);
        const ln = Number(lnStr) || 0;
        if (!tf || ln <= 0) return false;
        return ASSERT_RX.test([tf.lines[ln - 1] ?? '', tf.lines[ln] ?? '', tf.lines[ln - 2] ?? ''].join('\n'));
      });
      svc.upsert({
        eid: sym.eid,
        authorKind: 'agent',
        origin: 'extract',
        protectHuman: true,
        fields: { tests: { value: hits }, ...(asserted.length ? { tests_assert: { value: asserted } } : {}) },
      });
    }
  }

  // 模块键变化（2026-10-23：Python 根目录改成文件级模块）后，旧的 module→symbol contains 边
  // 会与新边并存；以 code_locations.module_eid 为准，清掉指向别处的同项目 auto contains。
  if (projectRowId) {
    db.prepare(
      `DELETE FROM relations
       WHERE kind = 'contains' AND provenance = 'auto'
         AND src IN (SELECT eid FROM elements WHERE project_id = ? AND type = 'code_module')
         AND dst IN (SELECT eid FROM elements WHERE project_id = ? AND type = 'code_symbol')
         AND NOT EXISTS (SELECT 1 FROM code_locations cl WHERE cl.eid = relations.dst AND cl.module_eid = relations.src)`,
    ).run(projectRowId, projectRowId);
  }

  // ---- 嵌套项目：补 project→project 的 contains 边 ----
  for (const name of [...nestedInFiles].sort()) {
    const child = db.prepare('SELECT eid FROM elements WHERE ref = ?').get(`project:${name}`) as { eid: number } | undefined;
    if (child && projectEid) {
      db.prepare(
        `INSERT OR IGNORE INTO relations (src, dst, kind, provenance, status, created_at) VALUES (?, ?, 'contains', 'auto', 'active', ?)`,
      ).run(projectEid, child.eid, at);
      edges++;
    }
  }

  // ---- 阶段 2：相对 import ----
  const fileSet = new Set(fileModules.keys());
  for (const [mod, specs] of importsByModule) {
    const fromEid = moduleEid.get(mod);
    if (!fromEid) continue;
    for (const spec of [...specs].sort()) {
      const fromFile = modules.get(mod)!.files[0]!;
      const target = resolveRelative(fromFile, spec, fileSet, modules);
      if (!target || target === mod) continue;
      const toEid = moduleEid.get(target);
      if (!toEid) continue;
      db.prepare(
        `INSERT OR IGNORE INTO relations (src, dst, kind, provenance, status, created_at) VALUES (?, ?, 'imports', 'auto', 'active', ?)`,
      ).run(fromEid, toEid, at);
      edges++;
    }
  }

  // ---- Python import：模块名解析成本项目模块，连 imports 边（2D 图上唯一会有的线）----
  if (pyImportsByModule.size) {
    const keySet = new Set(moduleEid.keys());
    const resolvePy = (fromMod: string, spec: string): string | null => {
      const dots = /^\.+/.exec(spec)?.[0].length ?? 0;
      const rest = spec.slice(dots).replace(/\./g, '/');
      let base = path.posix.dirname(fromMod);
      for (let i = 1; i < dots; i++) base = path.posix.dirname(base);
      const rel = path.posix.normalize(path.posix.join(base, rest));
      for (const k of [rel, rest]) if (k && k !== fromMod && keySet.has(k)) return k;
      return null;
    };
    for (const [mod, specs] of pyImportsByModule) {
      const fromEid = moduleEid.get(mod);
      if (!fromEid) continue;
      for (const spec of [...specs].sort()) {
        const target = resolvePy(mod, spec);
        if (!target) continue;
        const toEid = moduleEid.get(target);
        if (!toEid) continue;
        db.prepare(
          `INSERT OR IGNORE INTO relations (src, dst, kind, provenance, status, created_at) VALUES (?, ?, 'imports', 'auto', 'active', ?)`,
        ).run(fromEid, toEid, at);
        edges++;
      }
    }
  }

  // ---- v3：calls／triggers 边（第二遍，此时全部符号 E-号已就位）----
  const codeEdges: CodeEdge[] = [];
  const nodeMap = new Map<string, CodeNodeInfo>();
  const insCalls = db.prepare(
    `INSERT OR IGNORE INTO relations (src, dst, kind, provenance, status, created_at) VALUES (?, ?, 'calls', 'auto', 'active', ?)`,
  );
  const insTriggers = db.prepare(
    `INSERT OR IGNORE INTO relations (src, dst, kind, provenance, status, created_at) VALUES (?, ?, 'triggers', 'auto', 'active', ?)`,
  );
  // v4（E-2475）：跨文件 calls——只认显式命名导入；目标文件不在本次解析集合就只计数不连边
  const parsedFiles = new Set(symbols.map((s) => s.file));
  const resolveImport = (fromRel: string, spec: string): string | null => {
    if (!spec.startsWith('.')) return null;
    const base = path.posix.normalize(path.posix.join(path.posix.dirname(fromRel), spec));
    const cands = [
      base,
      base.replace(/\.(m?js|jsx|ts)$/, '.ts'),
      base.replace(/\.(m?js|jsx|ts)$/, '.mjs'),
      base + '.ts',
      base + '.mjs',
      base + '/index.ts',
    ];
    for (const c of cands) if (parsedFiles.has(c)) return c;
    return null;
  };
  let crossCalls = 0;
  let crossUnresolved = 0;
  for (const s of symbols) {
    const key = `${s.file}#${s.name}`;
    const from = symEid.get(key);
    if (from) nodeMap.set(key, { key, name: s.name, file: s.file, line: s.line });
    if (!from) continue;
    for (const c of s.calls) {
      const sameKey = `${s.file}#${c}`;
      const same = symEid.get(sameKey);
      if (same) {
        insCalls.run(from, same, at);
        edges++;
        codeEdges.push({ from: key, to: sameKey, kind: 'calls' });
        continue;
      }
      // 跨文件：本文件显式 import 的本地名 → 目标文件的导出名
      const imp = importedByFile.get(s.file)?.get(c);
      if (!imp) continue;
      const targetFile = resolveImport(s.file, imp.spec);
      const to = targetFile ? symEid.get(`${targetFile}#${imp.name}`) : undefined;
      if (!targetFile || !to) {
        crossUnresolved++;
        continue;
      }
      insCalls.run(from, to, at);
      edges++;
      crossCalls++;
      codeEdges.push({ from: key, to: `${targetFile}#${imp.name}`, kind: 'calls' });
    }
    for (const t of s.triggers) {
      for (const name of t.targets) {
        const toKey = `${s.file}#${name}`;
        const to = symEid.get(toKey);
        if (!to) continue;
        insTriggers.run(from, to, at);
        edges++;
        codeEdges.push({ from: key, to: toKey, kind: 'triggers', label: t.selector });
      }
    }
  }
  // 顶层注册的边已由 `@top` 符号承载（symbol→symbol），不再挂到模块元素上：
  // 模块级起点在反向可达里没有区分度，会让所有链都汇聚到模块节点上。

  // ---- v7 名字解析（TS checker）：补 namespace / 方法 / 别名 / 再导出的调用 ----
  // 词法只认裸标识符（`fn()`）与显式命名导入；`m.fn()`、`svc.upsert()`、别名再导出都连不上边。
  let resolvedCalls = 0;
  if (symbols.length && parsedFiles.size) {
    const keyByFileLine = new Map<string, string>();
    for (const s of symbols) keyByFileLine.set(`${s.file}:${s.line}`, `${s.file}#${s.name}`);
    try {
      const res = resolveCalls(root, [...parsedFiles], keyByFileLine);
      for (const rc of res.calls) {
        const from = symEid.get(rc.fromKey);
        const to = symEid.get(rc.toKey);
        if (!from || !to) continue;
        const w = insCalls.run(from, to, at);
        if (w.changes > 0) {
          edges++;
          resolvedCalls++;
          codeEdges.push({ from: rc.fromKey, to: rc.toKey, kind: 'calls' });
        }
      }
    } catch {
      // 解析器自身失败不该带崩抽取：记 0，词法边照旧
      resolvedCalls = -1;
    }
  }

  // ---- v3：终点驱动反向成链（chains.ts 纯函数；限深限量，绝不返回无界结果）----
  const sinksMap = new Map<string, Sink[]>();
  for (const s of symbols) {
    const key = `${s.file}#${s.name}`;
    if (s.sinks.length && symEid.has(key)) sinksMap.set(key, s.sinks);
  }
  const flows = buildFlows(nodeMap, codeEdges, sinksMap);
  let flowAdded = 0;
  let flowRemoved = 0;
  let flowChanged = 0;
  let flowKept = 0;
  const flowSamples: string[] = [];
  const nowRefs = new Set<string>();
  for (const f of flows) {
    const ref = `${projectName}:${flowRefSuffix(f)}`;
    nowRefs.add(ref);
    const members = f.members.map((m) => ({
      key: m.key,
      eid: symEid.get(m.key) ?? null,
      name: m.name,
      file: m.file,
      line: m.line,
      depth: m.depth,
      parent: m.parent,
      via: m.via,
    }));
    const r = svc.upsert({
      type: 'concept',
      ref,
      name: `${f.sinkKind} · ${f.target}`,
      summary:
        `链 ${f.members.length} 点 → 终点 ${f.sinkKind}:${f.target}` +
        (f.stateGroups.length ? `；互斥组 ${f.stateGroups.length} 处（按赋值点）` : '') +
        (f.truncated ? '（已截断）' : ''),
      authorKind: 'agent',
      origin: 'extract',
      protectHuman: true,
      fields: {
        kind: { value: 'flow' },
        sink: { value: { kind: f.sinkKind, target: f.target, at: f.sinks } },
        members: { value: members },
        entries: { value: f.entries },
        state_group: { value: f.stateGroups },
        // 链本身的成员关系来自 AST＝确定事实；"这条链与你正在改的东西有关"才是推断，由读侧标
        certainty: { value: 'EXTRACTED' },
        truncated: { value: f.truncated },
      },
    });
    if (!r.ok) continue;
    if (projectRowId) db.prepare('UPDATE elements SET project_id = ? WHERE eid = ?').run(projectRowId, r.data.eid);
    if (projectEid) {
      db.prepare(
        `INSERT OR IGNORE INTO relations (src, dst, kind, provenance, status, created_at) VALUES (?, ?, 'contains', 'auto', 'active', ?)`,
      ).run(projectEid, r.data.eid, at);
      edges++;
    }
    db.prepare("UPDATE elements SET state = 'draft', updated_at = ? WHERE eid = ? AND state = 'missing'").run(at, r.data.eid);
    const memNow = memberHash(JSON.stringify(members));
    const grpNow = groupHash(JSON.stringify(f.stateGroups));
    const short = ref.replace(`${projectName}:flow:`, '');
    const prev = prevFlowSign.get(ref);
    if (!prev) {
      flowAdded++;
      if (flowSamples.length < 6) flowSamples.push(`＋ ${short}（${members.length} 点）`);
    } else if (prev.mem !== memNow) {
      flowChanged++;
      if (flowSamples.length < 6) flowSamples.push(`～ ${short}（成员 ${prev.mem.split('|').length}→${members.length}）`);
    } else if (prev.grp !== grpNow) {
      // 成员一个没变、互斥组多了一个标志：2026-10-23 用 git 前后两版实测到的正是这种变化
      flowChanged++;
      if (flowSamples.length < 6) flowSamples.push(`～ ${short}（互斥组 ${prev.grp || '∅'} → ${grpNow || '∅'}）`);
    } else {
      flowKept++;
    }
  }
  // 终点消失＝这条链断了：标 missing，不删数据（隐藏≠删除，与裁剪同一条规矩）。
  // **只有全量扫描才有资格判"消失"**——增量跑时未解析的文件根本没有链，一律标 missing 会误杀（实测坑）。
  if (full) {
    for (const ref of prevFlowSign.keys()) {
      if (nowRefs.has(ref)) continue;
      const row = db.prepare("SELECT eid FROM elements WHERE ref = ? AND deleted_at IS NULL AND state != 'missing'").get(ref) as
        | { eid: number }
        | undefined;
      if (!row) continue;
      db.prepare("UPDATE elements SET state = 'missing', updated_at = ? WHERE eid = ?").run(at, row.eid);
      flowRemoved++;
      if (flowSamples.length < 6) flowSamples.push(`－ ${ref.replace(`${projectName}:flow:`, '')}`);
    }
  }

  // ---- 删除的文件：标 missing 并清增量状态 ----
  let removed = 0;
  for (const [abs] of stateMap) {
    if (!abs.startsWith(path.normalize(root) + path.sep)) continue;
    // 2026-10-22 修：扫父项目时子项目被跳过（不在 currentAbs），但它们的状态属于子项目，
    // 不能当成"文件已删"清掉——否则扫一次 workspace 就把三个子项目的增量水位全抹了。
    if (nested.some((n) => abs.startsWith(n.abs + path.sep))) continue;
    if (currentAbs.has(abs)) continue;
    const rel = path.relative(root, abs).replace(/\\/g, '/');
    // 2026-10-23 修：code_locations 只存**相对路径**，两个项目有同名文件（lib/client.js、test/...）时
    // 按 path 单查会误标别的项目的元素 missing。这里按 project_id（兜底 ref 前缀）限定到本项目。
    const locs = db
      .prepare(
        `SELECT cl.eid FROM code_locations cl JOIN elements e ON e.eid = cl.eid
         WHERE cl.path = ? AND (e.project_id = ? OR e.ref LIKE ?)`,
      )
      .all(rel, projectRowId, `${projectName}:%`) as Array<{ eid: number }>;
    for (const l of locs) db.prepare("UPDATE elements SET state = 'missing', updated_at = ? WHERE eid = ?").run(at, l.eid);
    db.prepare('DELETE FROM sync_state WHERE path = ?').run(abs);
    removed++;
  }

  // ---- 写增量状态 + 版本 ----
  const up = db.prepare(
    `INSERT INTO sync_state (path, mtime, size, sha, indexed_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(path) DO UPDATE SET mtime=excluded.mtime, size=excluded.size, sha=excluded.sha, indexed_at=excluded.indexed_at`,
  );
  for (const w of syncWrites) up.run(w.abs, w.mtime, w.size, w.sha, at);
  db.prepare(
    `INSERT INTO meta (key, value) VALUES ('extractor_version', ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).run(EXTRACTOR_VERSION);

  return {
    files: files.length,
    parsed,
    skipped,
    removed,
    nestedSkipped,
    modules: touchedModules.size,
    symbols: symbols.length,
    edges,
    partialModules: skippedByModule.size,
    full,
    ms: Date.now() - t0,
    truncated,
    docSymbols,
    docModules,
    docLinks,
    anchorMiss: [...anchorMiss.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 12)
      .map(([token, count]) => ({ token, count })),
    parseFailed,
    flows: flows.length,
    crossCalls,
    crossUnresolved,
    resolvedCalls,
    constraints,
    modelZones: modelZones.length,
    flowDiff: {
      added: flowAdded,
      removed: flowRemoved,
      changed: flowChanged,
      kept: flowKept,
      samples: flowSamples,
      scope: full ? 'full' : 'partial',
    },
  };
}

function resolveRelative(
  fromFile: string,
  spec: string,
  fileSet: Set<string>,
  modules: Map<string, ModAgg>,
): string | null {
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), spec));
  const noJs = base.replace(/\.(js|jsx|mjs|cjs)$/, '');
  const cands = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.js`,
    `${base}.mjs`,
    `${noJs}.ts`,
    `${noJs}.tsx`,
    `${base}/index.ts`,
    `${base}/index.tsx`,
    `${base}/index.js`,
  ];
  for (const c of cands) {
    if (fileSet.has(c)) return path.posix.dirname(c) === '.' ? '.' : path.posix.dirname(c);
  }
  if (modules.has(base)) return base;
  return null;
}

function langOf(file: string): string {
  if (file.endsWith('.ts') || file.endsWith('.tsx')) return 'typescript';
  if (file.endsWith('.js') || file.endsWith('.jsx') || file.endsWith('.mjs') || file.endsWith('.cjs')) return 'javascript';
  if (file.endsWith('.py')) return 'python';
  // html 只作为脚本容器进库，语言记 javascript（它的行号与源文件一一对齐）
  if (/\.html?$/i.test(file)) return 'javascript';
  return 'unknown';
}

/**
 * 编号回链：注释里显式写出的约束编号（`D5`／`P4`／`R16`…）→ 连到对应约束元素。
 * 只认库里 ref='constraint:<编号>' 真实存在的 token，所以注释写错编号不会造出悬空边；
 * 反过来「注释引用了库里没有的编号」= 待登记信号，见 stats.anchor_miss。
 */
function constraintAnchors(db: SqliteDatabase): Map<string, number> {
  const rows = db
    .prepare("SELECT eid, ref FROM elements WHERE deleted_at IS NULL AND ref LIKE 'constraint:%'")
    .all() as Array<{ eid: number; ref: string }>;
  const out = new Map<string, number>();
  for (const r of rows) {
    const token = r.ref.slice('constraint:'.length).toUpperCase();
    if (/^[A-Z]{1,3}\d[\d.]*$/.test(token)) out.set(token, r.eid);
  }
  return out;
}

/**
 * 可扫描文本：剔除 markdown 表格行（≥2 个 `|`）。
 * 实测坑：markdown 表格行里的 `| **D1** | 决策 | 选项 |` 是**表格里拿 D1 当示例**，
 * 不是"本函数遵循 D1"，被当成引用连了一条假边。表体里的编号是数据，注释里的编号才是引用——
 * 静态匹配分不清指代，所以宁可漏连（漏了可补），不可错连（错了下游会当真）。
 * 注意：只影响回链判断，doc 字段本身仍存原文。
 */
function scannable(doc: string): string {
  return doc
    .split('\n')
    .filter((l) => (l.match(/\|/g) ?? []).length < 2)
    .join('\n');
}

function reEsc(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 只认「标注式引用」＝ `实现名（编号）` 这一种形态。
 * 实测 2026-10-23：宽匹配 6 连 4 假，假的全是"提到编号"而非"遵循编号"——
 *   ① 反引号包住（`D5`／`P4`＝在列举语法示例）② 「」包住（「见 D5」＝在讨论文本形态）
 *   ③ 一段里两个以上编号（＝枚举）④ markdown 表格行（| **D1** | ＝表格列名示例）。
 * 静态匹配判不了指代，所以宁可漏连（漏了可补），不可错连（连错下游 AI 会当真）。
 */
function anchorsIn(doc: string, index: Map<string, number>): string[] {
  if (!doc || index.size === 0) return [];
  const hits = new Set<string>();
  for (const line of doc.split('\n')) {
    if ((line.match(/\|/g) ?? []).length >= 2) continue; // ④ 表格行
    for (const seg of line.match(/[（(]([^（）()]{1,80})[）)]/g) ?? []) {
      const inner = seg.slice(1, -1).toUpperCase();
      if (inner.includes('`') || /[「『“”‘’"]/.test(inner)) continue; // ①②
      const toks = [...index.keys()].filter((t) => new RegExp(`\\b${reEsc(t)}\\b`).test(inner));
      if (toks.length === 1) hits.add(toks[0]!); // ③ 多个＝枚举，不连
    }
  }
  return [...hits].sort();
}

/**
 * 未登记编号：线索，不是账。这里用宽口径（整行扫），因为报"注释引用了库里查无此号"
 * 只会引出人来补登记的动作，建错边才会污染数据——两侧的风险不对称。
 */
function collectMiss(doc: string, index: Map<string, number>, into: Map<string, number>): void {
  if (!doc) return;
  for (const m of scannable(doc).toUpperCase().matchAll(/\b([A-Z]{1,3}\d{1,3}(?:\.\d+)?)\b/g)) {
    const token = m[1]!;
    if (!index.has(token)) into.set(token, (into.get(token) ?? 0) + 1);
  }
}

// ---- v3：html 内嵌脚本／体扫描／终点识别（链模型的地基）----

/**
 * html → 行号与源文件一一对齐的纯 JS 文本（非 script 行留空行）。
 * 这样做 code_locations 的行号能直接指回 html 原行，2D 页不必拆成两个文件（不动产品结构）。
 * 保守处：`<script>` 与 `</script>` 同行时只取标签之间；带 src= 的外链脚本不取。
 */
export function inlineScriptFrom(text: string): { code: string; found: boolean } {
  const out: string[] = [];
  let inScript = false;
  let found = false;
  for (const l of text.split('\n')) {
    if (!inScript) {
      const m = /<script(?![^>]*\bsrc\s*=)[^>]*>/i.exec(l);
      if (m) {
        inScript = true;
        found = true;
        out.push(l.slice(m.index + m[0].length));
        continue;
      }
      out.push('');
      continue;
    }
    const close = /<\/script>/i.exec(l);
    if (close) {
      inScript = false;
      out.push(l.slice(0, close.index));
      continue;
    }
    out.push(l);
  }
  return { code: found ? out.join('\n') : '', found };
}

function parseErrorCount(sf: ts.SourceFile): number {
  return ((sf as unknown as { parseDiagnostics?: unknown[] }).parseDiagnostics ?? []).length;
}

/** 顶层 let/var 的名字：被它们被改写＝共享状态终点（互斥组就长在这里） */
export function topMutableNames(sf: ts.SourceFile): Set<string> {
  const out = new Set<string>();
  for (const st of sf.statements) {
    if (!ts.isVariableStatement(st)) continue;
    if ((st.declarationList.flags & ts.NodeFlags.Const) !== 0) continue;
    for (const d of st.declarationList.declarations) if (ts.isIdentifier(d.name)) out.add(d.name.text);
  }
  return out;
}

// SQL 写类语句的表名提取见 effects.ts 的 tableOfSql（规则表里 db 类规则用 targetFrom='sql'）

function literalText(n: ts.Node | undefined, sf: ts.SourceFile): string | null {
  if (!n) return null;
  if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) return n.text;
  if (ts.isTemplateExpression(n)) return n.getText(sf);
  return null;
}

/** 终点标识尽量取得可读：字符串字面量原样，函数调用取函数名，其余压空白截断 */
function argHint(a: ts.Expression | undefined, sf: ts.SourceFile): string {
  if (!a) return '?';
  if (ts.isStringLiteral(a) || ts.isNoSubstitutionTemplateLiteral(a)) return a.text.slice(0, 40);
  if (ts.isCallExpression(a) && ts.isIdentifier(a.expression)) return a.expression.text;
  if (ts.isIdentifier(a)) return a.text;
  if (ts.isPropertyAccessExpression(a) && ts.isIdentifier(a.expression)) return `${a.expression.text}.${a.name.text}`;
  return a.getText(sf).replace(/\s+/g, '').slice(0, 28);
}

function selectorOf(expr: ts.Expression, sf: ts.SourceFile): string {
  if (ts.isPropertyAccessExpression(expr)) {
    const t = expr.expression;
    if (ts.isCallExpression(t) && t.arguments.length && ts.isStringLiteral(t.arguments[0]!)) return t.arguments[0]!.text;
    return t.getText(sf).replace(/\s+/g, '').slice(0, 18);
  }
  return expr.getText(sf).replace(/\s+/g, '').slice(0, 18);
}

/** 回调里实际会调到的同文件符号（`onclick: () => setMode('anchor')` → setMode） */
function cbTargets(cb: ts.Node, local: Set<string>): string[] {
  if (ts.isIdentifier(cb) && local.has(cb.text)) return [cb.text];
  const out = new Set<string>();
  const v = (n: ts.Node): void => {
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && local.has(n.expression.text)) out.add(n.expression.text);
    n.forEachChild(v);
  };
  cb.forEachChild(v);
  return [...out].slice(0, 8);
}

/**
 * 链成员指纹：成员集合**加上每一跳的来源**（路径形状），不含行号——代码上下移动不该被报成链变了。
 * 只比集合不比 parent 会漏报：路径从 A 走变成从 B 走，是真实的因果变化（2026-10-23 路径化时定的口径）。
 */
function memberHash(json: string): string {
  try {
    const arr = JSON.parse(json) as Array<{ key?: string; name?: string; file?: string; parent?: string | null }>;
    return arr
      .map((m) => {
        const k = m.key ?? `${m.file ?? ''}#${m.name ?? ''}`;
        return m.parent ? `${k}<-${m.parent}` : k;
      })
      .sort()
      .join('|');
  } catch {
    return json;
  }
}

/** 互斥组指纹：兼容旧形状（string[]）与新形状（[{host,line,flags}]），只比集合内容不比顺序 */
function groupHash(json: string | null): string {
  if (!json) return '';
  try {
    const raw = JSON.parse(json) as unknown;
    if (!Array.isArray(raw)) return '';
    const items = raw.map((x) => {
      if (typeof x === 'string') return x;
      const o = x as { host?: string; flags?: string[] };
      return `${o.host ?? ''}={${[...(o.flags ?? [])].sort().join(',')}}`;
    });
    return items.sort().join('|');
  } catch {
    return '';
  }
}

interface BodyScan {
  calls: string[];
  reads: string[];
  sinks: Sink[];
  triggers: Array<{ selector: string; targets: string[] }>;
}

/** 赋值／引用表达式的"根"：`POS[eid]` → `POS`；`$('#linkForm').hidden` → `#linkForm`（显示用） */
function rootOf(expr: ts.Expression, sf: ts.SourceFile): { base: string; label: string } {
  let cur: ts.Expression = expr;
  while (ts.isPropertyAccessExpression(cur) || ts.isElementAccessExpression(cur)) cur = cur.expression;
  if (ts.isCallExpression(cur) && cur.arguments.length && ts.isStringLiteral(cur.arguments[0]!)) {
    return { base: cur.arguments[0]!.text, label: cur.arguments[0]!.text };
  }
  const text = cur.getText(sf).replace(/\s+/g, '').slice(0, 18);
  return { base: text, label: text };
}

/** 顶层声明里的数据绑定名（减去函数/类符号；函数值也排除） */
export function topDataNames(sf: ts.SourceFile, symbols: Set<string>): Set<string> {
  const out = new Set<string>();
  for (const st of sf.statements) {
    if (!ts.isVariableStatement(st)) continue;
    for (const d of st.declarationList.declarations) {
      if (!ts.isIdentifier(d.name) || symbols.has(d.name.text)) continue;
      const init = d.initializer;
      if (init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init) || ts.isClassExpression(init))) continue;
      out.add(d.name.text);
    }
  }
  return out;
}

/**
 * 扫一个节点范围之内：同文件调用、读到的数据绑定、终点效应、事件注册。
 * **终点判定不在这里**——全部交给 effects.ts 的规则表（类别抽象、语言特征只当数据），
 * 加一门语言或框架不应该需要动这个函数。
 * 只走同文件的符号名（跨文件要靠 import 解析，本轮不做，宁缺毋滥不连错边）。
 */
function scanScope(
  node: ts.Node,
  sf: ts.SourceFile,
  local: Set<string>,
  mutable: Set<string>,
  dataNames: Set<string>,
): BodyScan {
  const calls = new Set<string>();
  const reads = new Set<string>();
  const sinks: Sink[] = [];
  const triggers: BodyScan['triggers'] = [];
  const line = (p: number): number => sf.getLineAndCharacterOfPosition(p).line + 1;

  const assignShapeOf = (left: ts.Expression): AssignShape | null => {
    if (ts.isIdentifier(left)) return { base: left.text, indexed: false };
    if (ts.isPropertyAccessExpression(left)) {
      const r = rootOf(left.expression, sf);
      return { base: r.base, label: r.label, prop: left.name.text, indexed: false };
    }
    if (ts.isElementAccessExpression(left)) {
      const r = rootOf(left.expression, sf);
      return { base: r.base, label: r.label, indexed: true };
    }
    return null;
  };

  let inCallback = 0;
  const visit = (n: ts.Node): void => {
    // 作为实参传出去的函数体＝回调：里面的调用发生在事件触发时，**不是本函数此刻的调用**
    // ⇒ calls 不收它（否则 bindCache 会既 calls 又 triggers 同一目标，链出现重复边）；
    //   但它写的终点、读的绑定仍算这个函数的效应（注册即承诺）——2026-10-23 实测修正。
    if (
      (ts.isArrowFunction(n) || ts.isFunctionExpression(n)) &&
      n.parent &&
      ts.isCallExpression(n.parent) &&
      n.parent.arguments.includes(n)
    ) {
      inCallback++;
      n.forEachChild(visit);
      inCallback--;
      return;
    }
    if (ts.isCallExpression(n)) {
      const callee = n.expression.getText(sf);
      if (!inCallback && ts.isIdentifier(n.expression) && local.has(n.expression.text)) calls.add(n.expression.text);
      if (/\.addEventListener$/.test(callee) && n.arguments.length >= 2) {
        const evt = n.arguments[0];
        const cb = n.arguments[1];
        if (evt && ts.isStringLiteral(evt) && cb) {
          const targets = cbTargets(cb, local);
          if (targets.length) triggers.push({ selector: `${selectorOf(n.expression, sf)}:${evt.text}`, targets });
        }
      } else {
        for (const e of callEffects({ callee, firstLiteral: literalText(n.arguments[0], sf), firstHint: argHint(n.arguments[0], sf) })) {
          sinks.push({ ...e, line: line(n.getStart(sf)) });
        }
      }
    }
    if (ts.isBinaryExpression(n) && n.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && n.operatorToken.kind <= ts.SyntaxKind.LastAssignment) {
      const shape = assignShapeOf(n.left);
      if (shape) {
        for (const e of assignEffects(shape, mutable)) sinks.push({ ...e, line: line(n.getStart(sf)) });
      }
    }
    // 读侧：引用到项目级数据绑定，且此处不是声明本身／赋值左侧／被调用位置
    if (ts.isIdentifier(n) && dataNames.has(n.text)) {
      const p = n.parent;
      const asDecl = !!p && ts.isVariableDeclaration(p) && p.name === n;
      const asWrite = !!p && ts.isBinaryExpression(p) && p.left === n;
      const asCallee = !!p && ts.isCallExpression(p) && p.expression === n;
      if (!asDecl && !asWrite && !asCallee) reads.add(n.text);
    }
    n.forEachChild(visit);
  };
  visit(node);
  return {
    calls: [...calls].sort(),
    reads: [...reads].sort(),
    sinks: sinks.sort((a, b) => a.line - b.line),
    triggers: triggers.sort((a, b) => a.selector.localeCompare(b.selector)),
  };
}
