/**
 * 约束闭环 v3 · 外壳（shell）：贴着原代码的**不侵入申报壳**。
 *
 * 形态 v3（2026-10-27 用户改定，接在 v2 登记表之后）：
 *   - 登记表＝`<代码根>/codemap.shell.json`：`{ codemap-shell, framework, updated, files:[{path,models,since}] }`
 *     ——一条 entry＝一个被纳管的文件；**登记过＝管上了**（models 决定这个文件里哪些模型生效）；
 *   - 标注行＝正文里的机器协议注释，**一行四件＋结束标记**（正文不进注释）：
 *     `@ctl <Mxx> <E号|-> <这一行的角色> · codemap shell why <E号> @ctl-end`
 *     ——写下标注行＝完成申报；同一条约束跨 N 行就写 **N 行同 E 号**（每行只差角色），
 *     这 N 行本身就是那条约束的落点表（不再用 at: 写行号，行号会随编辑漂）；
 *     `@ctl-end` 是还原通道的锚：`shell strip` 只删"整行就是一条完整标注"的行。
 *   - 动词：mount（登记表加一条，绝不代写标注、**绝不写业务代码文件**）/ check（标注↔代码形态：ok/drift/undeclared）/
 *     import（ok 标注转 constraint_declare，默认 candidate；按 ②E 号认领同一条并把整组落点写进 `sites`＋各连 references 边）/
 *     sync（对账表头）/ list（看表）/ unmount（删条目）/ why（翻译给人看：按文件行，或按 E 号）/
 *     strip（还原为无 shell：整行删标注，三条判据全满足才删）；
 *
 * v1 的头部壳块注释（`// codemap-shell v1 · models:auto · framework:<hash>`）自 v2 起**只是普通注释**：
 * 留着不报错、也不参与任何判定；纳管的唯一事实源是登记表（`shellStatusFor`）。
 * 旧壳块若还在，check 会顺带如实说一句"头部残留旧壳块（已失效）"，不代删。
 *
 * 纪律：
 *   1. **判定唯一源**：核验用 `collectModelFacts`（与 extract 同一套 collector），本文件只做协议解析、
 *      对端配对与摘要——不手抄 20 模型的判定。
 *   2. **写作不打断**：没有事中提示，只有收尾 check；check 永远不返回非零退出码（warn 级，D32）。
 *   3. **宁漏不误**：undeclared 只列不代写；待做模型只做词法核验并如实标注。
 *   4. **登记表只记已纳管文件**：全量代码清单的唯一事实源是库里的 code_locations，不往登记表抄一份（必漂移）。
 */

import ts from 'typescript';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  collectModelFacts,
  type ModelFacts,
} from '../code/models.js';
import {
  FRAMEWORK,
  frameworkHash,
  type AllModelId,
  type FrameworkEntry,
} from '../code/framework.js';
import { inlineScriptFrom, topDataNames, topMutableNames } from '../code/extract.js';
import type { SqliteDatabase } from '../store/sqlite.js';
import type { ElementService } from './elements.js';
import { declareConstraint } from './declared.js';

// ---------------------------------------------------------------- 类型

export interface ShellBlock {
  line: number;
  /** 协议版本（v1 头部壳块行里的 v\<N\>）；**v2 起只用于识别"这是行旧壳块注释"，判定一律看登记表** */
  version: number;
  models: 'auto' | AllModelId[];
  hash: string;
}

/**
 * 标注语法 **v3**（2026-10-27 用户改定，替换 v2 的"陈述＋一堆键值"）——**只四件，不写约束正文**：
 *
 *     // @ctl <类别> <约束 id> <这一行的角色> · <查询命令> @ctl-end
 *     // @ctl M10 E-9170 双写 · codemap shell why E-9170 @ctl-end
 *
 *  ①类别＝M01–M20（FRAMEWORK 的模型号）；②id＝库里那条约束的 E 号（还没入库写 `-`）；
 *  ③行角色＝**这一行**在这条约束里演什么（写者/读者/守卫/双写/存下的…）；
 *  ④查询命令＝复制即可跑的那句 `codemap shell why …`。
 *
 *  **约束正文、断言、绑定一律不进注释**（v2 的毛病：正文抄进注释＝改一次正文要改 N 行注释，
 *  而且 9 行受约束就出现 9 段几乎一样的正文）。正文只活在库里，注释只回答"这行归哪条规矩管"。
 *
 *  **一条约束跨 N 行 ＝ N 行同 id 的标注**，每行只差角色——"谁在哪一行"由行本身表达，
 *  不再用 `at:` 写行号（行号会随编辑漂移）。同 id 的标注行集合**就是**这条约束的落点表。
 *
 *  **结束标记 `@ctl-end` 是还原通道的锚**（用户要求：将来要能退回无 shell）：
 *  `codemap shell strip` 只删"整行就是一条完整标注（`@ctl` 起、`@ctl-end` 止、注释前无代码）"的行；
 *  缺 end 的判 drift、行内嵌在代码后面的不代删——**删得干净、也不误伤业务代码**。
 */
export interface CtlAnnotation {
  line: number;
  /** ①类别 */
  model: string;
  /** ②库里那条约束的 E 号；`-`＝还没入库（返回 id 为 undefined） */
  id?: string;
  /** ③这一行在这条约束里演什么 */
  role?: string;
  /** ④注释里写的查询命令原文（给人复制粘贴；不参与形态核验） */
  cmd?: string;
  /** 形态不完整／旧语法的原因（check 判 bad-syntax，**不静默丢**） */
  bad?: string;
  raw: string;
}

export type AnnStatus = 'ok' | 'drift' | 'unknown-model' | 'bad-syntax';

export interface AnnCheck {
  line: number;
  model: string;
  status: AnnStatus;
  detail?: string;
  /** ②约束 id（同 id 的多行＝同一条约束的多个落点） */
  id?: string | null;
  /** ③这一行在这条约束里演什么 */
  role?: string | null;
  /** ④注释里写的查询命令原文 */
  cmd?: string | null;
}

export interface FactDigest {
  model: AllModelId;
  values: string[];
  line: number;
  hint: string;
}

export interface ShellCheckReport {
  file: string;
  /** 在这个文件所属的登记表里有它这一条 ⇒ 已纳管 */
  mounted: boolean;
  hashStale: boolean;
  shellModels: string;
  /** 登记表绝对路径（没有表＝null） */
  registry: string | null;
  /** 这个文件在登记表里的行号 */
  registryLine: number | null;
  /** v1 残留的头部壳块注释行号（只提示） */
  legacyHeader: number | null;
  annotations: AnnCheck[];
  /** 按 `id:` 归并出来的**组约束**（多行同 id＝同一条规矩的多个参与者） */
  groups: AnnGroup[];
  /** 结构事实里没有对应标注的条目（只列不代写；截前 3） */
  undeclared: FactDigest[];
  undeclaredTotal: number;
  factsCount: number;
  notes: string[];
}

// ---------------------------------------------------------------- 协议解析

// 协议版本：v1＝文件头插壳块注释；v2＝纳管状态搬到项目根登记表（@ctl 仍带正文＋一堆键值）；
// **v3（2026-10-27 用户改定）＝标注只写四件（类别／E 号／行角色／查询命令）＋ 结束标记，正文不进注释**。
// 纳管状态自 v2 起一律只看登记表；旧版壳块注释不再参与判定，但 check 会如实说"残留、已失效"——不代删（那是侵入，D32）。
export const SHELL_PROTOCOL_VERSION = 3;
/** 登记表文件名（放在被纳管代码的项目根） */
export const SHELL_REGISTRY_FILE = 'codemap.shell.json';
const SHELL_RE = /codemap-shell\s+v(\d+)\s*·\s*models:([\w,:./-]+)\s*·\s*framework:([0-9a-f]{4,16})/;
/** 结束标记：一条标注的右边界。**还原通道（shell strip）靠它定位整条标注**，缺它＝形态不完整 */
export const CTL_END = '@ctl-end';
/** v3：`@ctl M10 E-9170 双写 · codemap shell why E-9170 @ctl-end`；id 位写 `-`＝还没入库 */
const CTL_V3_RE = /^@ctl\b\s*:?\s*([A-Za-z]\d{2})\s+(E-\d+|-)\s+([\s\S]*)$/;
/** v2 旧写法（`@ctl:M05 陈述 · bind:…`）：认出来是为了"报给你换掉"，不是继续按老规矩核 */
const CTL_V2_RE = /^@ctl\s*:?\s*([A-Za-z]\d{2})\b/;
/** ④查询命令：注释里那句可复制执行的 `codemap shell why …` */
const WHY_CMD_RE = /codemap\s+shell\s+why\b/;
/** 注释前缀（行首允许缩进＋一个注释符；用于 strip 判"这一行除注释外没有代码"） */
const COMMENT_HEAD_RE = /^\s*(?:\/\/+|\/\*+|#+|<!--)/;

/** 行内剥去注释前缀后找 @ctl（`//`、`<!-- -->`、`/* *\/`、`#` 都认） */
function stripComment(raw: string): string {
  return raw
    .replace(/^\s*(?:\/\/+|\/\*+|#+|<!--)\s?/, '')
    .replace(/\*\/\s*$|-->\s*$/, '')
    .trim();
}

/** v1 的头部壳块注释解析。**v2 起不再参与任何判定**，只用于"残留了就说一句"（见 shellStatusFor.legacyHeader）。 */
export function parseShellBlock(text: string): ShellBlock | null {
  const lines = text.split(/\r?\n/).slice(0, 8);
  for (let i = 0; i < lines.length; i++) {
    const m = SHELL_RE.exec(stripComment(lines[i]!));
    if (!m) continue;
    const modelsRaw = m[2]!;
    const models: 'auto' | AllModelId[] =
      modelsRaw === 'auto'
        ? 'auto'
        : (modelsRaw
            .split(',')
            .map((s) => s.toUpperCase())
            .filter((s) => s in FRAMEWORK) as AllModelId[]);
    return { line: i + 1, version: Number(m[1]), models, hash: m[3]! };
  }
  return null;
}

// ---------------------------------------------------------------- 登记表（v2：纳管状态的唯一事实源）

export interface ShellEntry {
  /** 相对登记表所在目录，斜杠分隔 */
  path: string;
  /** auto＝FRAMEWORK 全 20 模型；数组＝只管列出的这几个 */
  models: 'auto' | AllModelId[];
  /** 纳管日期 YYYY-MM-DD */
  since: string;
}

export interface ShellRegistry {
  /** 登记表绝对路径 */
  file: string;
  /** 其所在目录＝entry.path 的基准 */
  dir: string;
  version: number;
  framework: string;
  updated: string;
  /** 人写的那句说明，重写时原样保住 */
  note: string | null;
  entries: ShellEntry[];
  /** 原文：只为算"这条 entry 在第几行"，卡上能点过去 */
  text: string;
}

export interface ShellStatus {
  /** 在这个文件所在的登记表里有它 ⇒ 管上了（@ctl 才算申报） */
  mounted: boolean;
  versionOld: boolean;
  hashStale: boolean;
  models: 'auto' | AllModelId[];
  /** 登记表绝对路径；一张都没有＝null */
  registry: string | null;
  /** 该文件在登记表里的行号（JSON 被手改得对不上字面＝null） */
  line: number | null;
  /** v1 残留的头部壳块注释在第几行；**只提示，不参与判定** */
  legacyHeader: number | null;
  /** 登记表协议版本（没有表／读不了＝null） */
  registryVersion: number | null;
  /** 登记表存在但读不了／JSON 坏了 */
  error: string | null;
}

const norm = (p: string) => p.replace(/\\/g, '/');
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const today = () => new Date().toISOString().slice(0, 10);

function modelList(segs: string[]): AllModelId[] {
  const out: AllModelId[] = [];
  for (const s of segs) {
    const id = s.trim().toUpperCase();
    if (!id || !(id in FRAMEWORK)) continue;
    if (!out.includes(id as AllModelId)) out.push(id as AllModelId);
  }
  return out;
}

/** `models` 字段容错：字符串 "M01,M05"、数组、"auto"/缺省 都认；非法形态＝null（调用侧按"管不了"处理） */
function parseModels(raw: unknown): 'auto' | AllModelId[] | null {
  if (raw == null || raw === 'auto') return 'auto';
  if (typeof raw === 'string') return modelList(raw.split(','));
  if (Array.isArray(raw)) return modelList(raw.map((x) => String(x)));
  return null;
}

/** 从文件所在目录**向上**找最近一张登记表（到盘根为止）；floor＝最晚看到哪一级目录 */
function walkUpForRegistry(abs: string, floor?: string): string | null {
  let dir = path.dirname(path.resolve(abs));
  const stop = floor ? path.resolve(floor) : null;
  for (;;) {
    const cand = path.join(dir, SHELL_REGISTRY_FILE);
    if (existsSync(cand)) return cand;
    if (stop && dir === stop) return null;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    if (stop && !norm(dir + '/').startsWith(norm(stop) + '/')) return null;
    dir = parent;
  }
}

/**
 * 读一张登记表。**读坏了不抛**：返回 error，由 check/preflight 如实报出来——
 * 一张坏 JSON 不该让整条链路崩，也不该被当成"没人纳管"。
 *
 * **不缓存**（2026-10-27 修）：原来按 `mtimeMs+size` 做缓存键，结果等长改写（`"framework":"161066a"`→`"dead007"`）
 * 在同一毫秒内写完再读会命中旧值——"我手改了表，工具还说老样子"。表只有一两 KB，读一次比一次 sqlite 查询便宜得多。
 */
export function loadRegistryFile(regPath: string): { reg: ShellRegistry | null; error: string | null } {
  const put = (reg: ShellRegistry | null, error: string | null) => ({ reg, error });
  if (!existsSync(regPath)) return put(null, '登记表读不到');
  let text = '';
  try {
    text = readFileSync(regPath, 'utf8');
  } catch (e) {
    return put(null, `登记表读不了：${(e as Error).message.slice(0, 60)}`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    return put(null, `登记表 JSON 解析失败：${(e as Error).message.slice(0, 60)}`);
  }
  const o = raw as { [k: string]: unknown };
  if (!o || typeof o !== 'object' || !Array.isArray(o.files)) return put(null, '登记表缺 files 数组');
  const dir = path.dirname(regPath);
  const entries: ShellEntry[] = [];
  for (const f of o.files as unknown[]) {
    const it = f as { path?: unknown; models?: unknown; since?: unknown };
    if (typeof it?.path !== 'string' || !it.path.trim()) continue;
    const rel = norm(it.path.trim().replace(/^\.\//, ''));
    const models = parseModels(it.models);
    entries.push({ path: rel, models: models ?? [], since: typeof it.since === 'string' ? it.since : '' });
  }
  return put(
    {
      file: regPath,
      dir,
      version: Number(o['codemap-shell']) || 0,
      framework: typeof o.framework === 'string' ? o.framework : '',
      updated: typeof o.updated === 'string' ? o.updated : '',
      note: typeof o.note === 'string' ? o.note : null,
      entries,
      text,
    },
    null,
  );
}

/** 从**目录或文件**向上找最近一张登记表（目录自己也算）。导出它＝CLI 的 `list` 要能指名看某处的表 */
export function registryPathNear(p: string): string | null {
  const abs = path.resolve(p);
  let isDir = false;
  try {
    isDir = statSync(abs).isDirectory();
  } catch {
    isDir = false;
  }
  let dir = isDir ? abs : path.dirname(abs);
  for (;;) {
    const cand = path.join(dir, SHELL_REGISTRY_FILE);
    if (existsSync(cand)) return cand;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** 读侧：项目根下的登记表（没有＝null，不创建） */
export function readRegistryAt(root: string): ShellRegistry | null {
  const p = registryPathNear(root);
  if (!p) return null;
  return loadRegistryFile(p).reg;
}

function entryLineOf(text: string, rel: string): number | null {
  const re = new RegExp(`"path"\\s*:\\s*"${esc(rel)}"`);
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) if (re.test(lines[i]!)) return i + 1;
  return null;
}

/**
 * 纳管状态判定：**纳管判定的唯一入口＝本函数**——读项目根 codemap.shell.json 的条目；check／preflight／CLI 一律走它，
 * 不得再用"文件头出现过 codemap-shell"或 v1 壳块注释判纳管。
 *
 * 沿革两条都要守：
 *   - 2026-10-26：不能拿"文件里出现过 codemap-shell 这五个字"判挂壳——文档注释也会命中，卡上于是谎报"已挂壳"；
 *   - 2026-10-27：不能拿"文件头那行 v1 壳块注释"判纳管——那行注释已取消，**登记表才是事实源**；
 *     残留的旧壳块只是普通注释，留着不影响判定，也不会有人替你删。
 */
export function shellStatusFor(abs: string, text?: string): ShellStatus {
  const out: ShellStatus = {
    mounted: false,
    versionOld: false,
    hashStale: false,
    models: 'auto',
    registry: null,
    line: null,
    legacyHeader: null,
    registryVersion: null,
    error: null,
  };
  const regPath = walkUpForRegistry(abs);
  if (regPath) {
    out.registry = regPath;
    const { reg, error } = loadRegistryFile(regPath);
    // @ctl M04 E-9519 守卫-使用 · codemap shell why E-9519 @ctl-end
    if (reg) {
      out.registryVersion = reg.version;
      const rel = norm(path.relative(reg.dir, path.resolve(abs)));
      const entry = reg.entries.find((e) => e.path.toLowerCase() === rel.toLowerCase());
      if (entry) {
        out.mounted = true;
        out.models = entry.models;
        out.line = entryLineOf(reg.text, entry.path);
        out.versionOld = reg.version !== SHELL_PROTOCOL_VERSION;
        out.hashStale = reg.framework !== frameworkHash();
      }
    } else {
      out.error = error;
    }
  }
  let body = text;
  if (body === undefined) {
    try {
      body = readFileSync(abs, 'utf8');
    } catch {
      body = undefined;
    }
  }
  if (body !== undefined) out.legacyHeader = parseShellBlock(body)?.line ?? null;
  return out;
}

/** 写侧：这个文件该落到哪张登记表——项目根（含）以内已有最近的一张就用它，否则落在项目根。
 *  **根外的文件直接拒绝**：一张表管一个代码根，绝不把表写到别处去（用户 2026-10-27 定的形态＝"代码根目录下加一个外壳文件"）。 */
export function registryPathFor(root: string, abs: string): string {
  const base = path.resolve(root);
  const target = path.resolve(abs);
  const inside = target === base || norm(target + '/').startsWith(norm(base) + '/');
  if (!inside) throw new Error(`登记不了：${target} 在项目根之外（${base}）——登记表只放在被纳管代码的根目录下`);
  return walkUpForRegistry(target, base) ?? path.join(base, SHELL_REGISTRY_FILE);
}

function emptyRegistry(file: string): ShellRegistry {
  return {
    file,
    dir: path.dirname(file),
    version: SHELL_PROTOCOL_VERSION,
    framework: frameworkHash(),
    updated: '',
    note: null,
    entries: [],
    text: '',
  };
}

const DEFAULT_NOTE =
  'codemap 申报外壳登记表：files[].path 相对本目录；models＝auto 或 ["M01","M05"]；纳管以本表为准（业务代码文件里不写头部注释），@ctl 标注行仍写在代码里';

function saveRegistry(reg: ShellRegistry): void {
  const files = [...reg.entries]
    .sort((a, b) => a.path.localeCompare(b.path))
    .map((e) => ({ path: e.path, models: e.models, since: e.since || today() }));
  reg.updated = new Date().toISOString().slice(0, 19);
  const body = {
    'codemap-shell': SHELL_PROTOCOL_VERSION,
    framework: frameworkHash(),
    updated: reg.updated,
    note: reg.note ?? DEFAULT_NOTE,
    files,
  };
  writeFileSync(reg.file, JSON.stringify(body, null, 2) + '\n', 'utf8');
}

function readOrCreateRegistry(regPath: string): ShellRegistry {
  if (!existsSync(regPath)) return emptyRegistry(regPath);
  const { reg, error } = loadRegistryFile(regPath);
  if (reg) return reg;
  throw new Error(error ?? '登记表读不了');
}

/**
 * 解析 @ctl 标注（v3）。
 * **一条标注必须自成一行**：剥掉注释符后第一个字就是 `@ctl`——这既是"读得干净"，也是 strip 敢整行删的前提
 * （文档注释里的 ` * // @ctl …`、行内嵌在代码后面的标注都不算申报，只提示）。
 * 形态缺件（缺角色／缺命令／缺结束标记）不静默：收进 `bad`，check 报 bad-syntax，import 跳过。
 */
export function parseCtlAnnotations(text: string): CtlAnnotation[] {
  const out: CtlAnnotation[] = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const body = stripComment(lines[i]!);
    const seg = body.trim();
    if (!seg.startsWith('@ctl')) continue; // 占位符/散文/文档注释里的例子一律不算申报
    const m = CTL_V3_RE.exec(seg);
    if (!m) {
      const v2 = CTL_V2_RE.exec(seg);
      out.push({
        line: i + 1,
        model: (v2 ? v2[1]! : 'M--').toUpperCase(),
        raw: body,
        bad: v2
          ? 'v2 旧语法（带正文＋键值）：v3 只写「类别 E号 行角色 · 命令 @ctl-end」，正文留在库里——重写这一行，或 codemap shell strip'
          : 'v3 形态对不上：应为「@ctl <Mxx> <E号|-> <行角色> · <命令> @ctl-end」',
      });
      continue;
    }
    const model = m[1]!.toUpperCase();
    const id = m[2] === '-' ? undefined : m[2]!;
    const tail = m[3]!.trim();
    const bad: string[] = [];
    const endAt = tail.lastIndexOf(CTL_END);
    if (endAt < 0) bad.push(`缺结束标记 ${CTL_END}（它是"整条标注到此为止"的凭据，还原通道靠它定位）`);
    if (endAt >= 0) {
      const after = tail.slice(endAt + CTL_END.length).trim();
      if (after) bad.push(`${CTL_END} 后面还有字「${after.slice(0, 20)}」——标注到此为止，后面别再写东西`);
    }
    const inner = (endAt >= 0 ? tail.slice(0, endAt) : tail).trim();
    const cm = WHY_CMD_RE.exec(inner);
    const strip = (s: string) => s.replace(/^[\s·|｜:：,，]+|[\s·|｜:：,，]+$/g, '').trim();
    const cmd = cm ? inner.slice(cm.index).trim() : '';
    const role = cm ? strip(inner.slice(0, cm.index)) : strip(inner);
    if (!role) bad.push('缺 ③行角色（这一行在这条约束里演什么：写者/读者/守卫/双写…）');
    if (!cmd) bad.push(`缺 ④查询命令（补一句「codemap shell why ${id ?? '<文件>'}」，让读代码的人不查文档也知道去哪看）`);
    out.push({ line: i + 1, model, id, role, cmd: cmd || undefined, bad: bad.length ? bad.join('；') : undefined, raw: body });
  }
  return out;
}

/**
 * "像一条标注、却没被认成申报"的注释行（只提示，不静默当没事）。
 * 判据收得很窄：**是注释行、且带 `@ctl-end`**——那才像一条完整标注被放错了位置；
 * 散文/帮助文案/代码里的字符串提到 @ctl 都不算（否则满屏假警报，等于没有信号）。
 */
export function strayCtlLines(text: string): number[] {
  const out: number[] = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!;
    if (!raw.includes(CTL_END)) continue;
    if (/^\s*\*/.test(raw)) continue; // 文档块续行里的示例
    if (/^\s*\/\*\*/.test(raw)) continue; // 单行文档注释（`/** … 示例 … */`）里的示例
    if (!COMMENT_HEAD_RE.test(raw)) continue; // 不是注释行（字符串/代码）：不算
    if (stripComment(raw).trim().startsWith('@ctl')) continue; // 正牌：自成一行
    out.push(i + 1);
  }
  return out;
}

// ---------------------------------------------------------------- 采集（判定同源）

interface SymRange {
  name: string;
  line: number;
  endLine: number;
}

function fileExts(rel: string): { ts: boolean; html: boolean; css: boolean; py: boolean } {
  const e = path.extname(rel).toLowerCase();
  return {
    ts: ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'].includes(e),
    html: e === '.html',
    css: e === '.css',
    py: ['.py', '.pyi'].includes(e),
  };
}

/** 轻量符号范围（只为把 facts 站点归到符号；判定不在这——判定在 collector 里） */
function symbolRanges(sf: ts.SourceFile): SymRange[] {
  const lineAt = (pos: number) => sf.getLineAndCharacterOfPosition(pos).line + 1;
  const out: SymRange[] = [];
  for (const stmt of sf.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name) {
      out.push({ name: stmt.name.text, line: lineAt(stmt.getStart(sf)), endLine: lineAt(stmt.getEnd()) });
    } else if (ts.isClassDeclaration(stmt) && stmt.name) {
      const cls = stmt.name.text;
      out.push({ name: cls, line: lineAt(stmt.getStart(sf)), endLine: lineAt(stmt.getEnd()) });
      for (const m of stmt.members) {
        if (ts.isMethodDeclaration(m) && ts.isIdentifier(m.name)) {
          out.push({ name: `${cls}.${m.name.text}`, line: lineAt(m.getStart(sf)), endLine: lineAt(m.getEnd()) });
        }
      }
    } else if (ts.isVariableStatement(stmt)) {
      for (const d of stmt.declarationList.declarations) {
        if (ts.isIdentifier(d.name) && d.initializer && (ts.isArrowFunction(d.initializer) || ts.isFunctionExpression(d.initializer))) {
          out.push({ name: d.name.text, line: lineAt(stmt.getStart(sf)), endLine: lineAt(stmt.getEnd()) });
        }
      }
    }
  }
  return out;
}

export interface Collected {
  text: string;
  rel: string;
  facts: ModelFacts;
}

/** 解析文件并跑同一套 collector（html 走行对齐的内嵌 script，与 extract 同法） */
export function collectFile(rel: string, text: string): Collected {
  const { ts: isTs, html: isHtml } = fileExts(rel);
  let code = text;
  if (isHtml) {
    const inl = inlineScriptFrom(text);
    code = inl.found ? inl.code : '';
  }
  if (!isTs && !isHtml) {
    // 纯 CSS 等：只造空 facts，CSS 端由 parseCssDigest 单独处理
    return { text, rel, facts: emptyFacts() };
  }
  const sf = ts.createSourceFile(rel.replace(/\.[^.]+$/, '.script.ts'), code, ts.ScriptTarget.Latest, true);
  const symbols = symbolRanges(sf);
  const fnNames = new Set(symbols.map((s) => s.name.split('.').pop()!));
  const mutable = topMutableNames(sf);
  const dataNames = topDataNames(sf, fnNames);
  const facts = collectModelFacts({
    file: rel,
    sf,
    symbols,
    mutable,
    dataNames,
    html: isHtml ? text : undefined,
  });
  return { text, rel, facts };
}

function emptyFacts(): ModelFacts {
  return {
    groups: [], reads: [], classWrites: [], cssClasses: [], domQueries: [], domAppends: [],
    domClears: [], domEarly: [], keySymbols: [], dualWrites: [], storageWrites: [],
    eventHandlers: [], guards: [], reentrant: [], identReads: [], sorts: [], consumes: [],
    cacheHits: [], cacheStores: [], keyUses: [], keyBuilders: [], disposers: [],
  };
}

// ---------------------------------------------------------------- 结构事实摘要

const LOW = (s: string) => s.toLowerCase();

/** 已实现模型 → 文件内"结构事实"条目（对端配齐才算一条；宁漏不误） */
export function digestFacts(rel: string, facts: ModelFacts, text: string): FactDigest[] {
  const out: FactDigest[] = [];
  // M01：成组 flag + 读者
  for (const g of facts.groups) {
    if (g.flags.length < 2) continue;
    const covered = facts.reads.some((r) => r.flag === g.flags[0]!.name);
    if (!covered) continue;
    out.push({ model: 'M01', values: [g.discriminant, ...g.flags.map((f) => f.name)], line: g.flags[0]!.line, hint: `exactly-one（${g.flags.map((f) => f.name).join('/')}）` });
  }
  // M02：同一目标 ≥2 handler
  const byTarget = new Map<string, { target: string; event: string; line: number; n: number }>();
  for (const h of facts.eventHandlers) {
    const k = `${h.target}@${h.event}`;
    const cur = byTarget.get(k);
    if (cur) cur.n++;
    else byTarget.set(k, { target: h.target, event: h.event, line: h.line, n: 1 });
  }
  for (const [, v] of byTarget) {
    if (v.n < 2) continue;
    out.push({ model: 'M02', values: [v.event, v.target], line: v.line, hint: `${v.n} 个 handler 重叠于同一目标` });
  }
  // M03：查询→搬移成对
  for (const q of facts.domQueries) {
    const ap = facts.domAppends.find((a) => a.symbol === q.symbol);
    if (!ap) continue;
    out.push({ model: 'M03', values: [q.selector, q.varName ?? '', ap.targetExpr], line: q.line, hint: `搬移 ${q.sourceExpr}→${ap.targetExpr}；清层${facts.domClears.some((c) => c.symbol === q.symbol) ? '有' : '缺'}、早退${facts.domEarly.some((c) => c.symbol === q.symbol) ? '有' : '缺'}` });
  }
  // M04：guard→use（同符号、use 在 guard 之后）
  for (const g of facts.guards) {
    if (!(g.derived || g.collection || g.dom)) continue;
    if (!facts.identReads.some((r) => r.name === g.x && r.line > g.endLine)) continue;
    out.push({ model: 'M04', values: [g.x], line: g.line, hint: `守卫 ${g.x} 之后有被保护的 use` });
  }
  // M05：sort→同链消费
  for (const s of facts.sorts) {
    const c = facts.consumes.find(
      (x) => x.symbol === s.symbol && (x.receiver === s.target || (s.varName && x.receiver === s.varName) || (x.receiverStart >= s.pos && x.receiverStart <= s.end)),
    );
    if (!c) continue;
    out.push({ model: 'M05', values: [s.target, s.varName ?? ''].filter(Boolean), line: s.line, hint: `sort→${c.kind}` });
  }
  // M08：cache 写读同存
  for (const st of facts.cacheStores) {
    const hit = facts.cacheHits.find((h) => h.cache === st.cache);
    if (!hit) continue;
    const missing = st.cache ? hit.fields.filter((f) => !st.fields.includes(f)) : [];
    out.push({ model: 'M08', values: [st.cache, ...st.fields], line: st.line, hint: `guard 字段 vs 写字段${missing.length ? `：缺 ${missing.join('/')}` : '齐'}` });
  }
  // M10：同一 RHS 双写 / state→storage 镜像
  const byValue = new Map<string, Set<string>>();
  for (const w of facts.dualWrites) {
    for (const id of w.rhsIds) {
      if (!byValue.has(id)) byValue.set(id, new Set());
      byValue.get(id)!.add(w.kind);
    }
  }
  for (const [id, kinds] of byValue) {
    if (kinds.size < 2) continue;
    const dw = facts.dualWrites.find((w) => w.rhsIds.includes(id));
    out.push({ model: 'M10', values: [id, ...dw?.rhsIds ?? []], line: dw?.line ?? 1, hint: `同一值写进 ${[...kinds].join('+')}` });
  }
  for (const sw of facts.storageWrites) {
    if (!sw.stateReads.length) continue;
    out.push({ model: 'M10', values: [...sw.stateReads, sw.keyText], line: sw.line, hint: `镜像：state(${sw.stateReads.join('/')})→storage(${sw.keyText})` });
  }
  // M11：disposer 未回收（负例更有用）
  for (const d of facts.disposers) {
    if (d.collected !== 'bare' && d.cleanupLine) continue;
    out.push({ model: 'M11', values: [d.event, d.holder ?? ''], line: d.line, hint: d.collected === 'bare' ? '裸调用：未收集 disposer' : '已收集但未见清理' });
  }
  // M15：键读写成对 / 构造器一侧
  const byKey = new Map<string, Set<string>>();
  for (const k of facts.keyUses) {
    const name = k.keyName ?? k.keyText;
    if (!byKey.has(name)) byKey.set(name, new Set());
    byKey.get(name)!.add(k.kind);
  }
  for (const [name, kinds] of byKey) {
    const ku = facts.keyUses.find((x) => (x.keyName ?? x.keyText) === name);
    const builder = facts.keyBuilders.some((b) => name.startsWith(b.name));
    if (kinds.size < 2 && !builder) continue;
    out.push({ model: 'M15', values: [name], line: ku?.line ?? 1, hint: `键 ${name}：${[...kinds].join('/')}${builder ? ' + 构造器' : builder ? '' : '（构造器缺侧）'}` });
  }
  // M16：JS 类 ↔ CSS 对端
  for (const w of facts.classWrites) {
    const css = facts.cssClasses.some((c) => c.className === w.className);
    if (!css) continue;
    out.push({ model: 'M16', values: [w.className], line: w.line, hint: `classList ↔ CSS .${w.className}` });
  }
  // M12：置位 → 异步 → finally 清除。**缺 finally 才是重点**（漏清除＝后续操作永久失效）
  for (const r of facts.reentrant) {
    out.push({
      model: 'M12',
      values: [r.flag],
      line: r.line,
      hint: `${r.flag}：置位${r.hasAwait ? '→异步' : '（无 await）'}${r.clearedInFinally ? '→finally 清除 ✓' : '→**缺 finally 清除**'}`,
    });
  }
  // M19：同一开关被 ≥3 处读＝扇出（单一事实源的候选）
  // 口径（2026-10-26 落地，仍是"宁漏不误"）：只数 facts.reads 的读者，而 reads 只收**项目级可变绑定**
  // （顶层 let/var）——const 配置对象、局部变量都不算，所以这只覆盖"共享开关"那一类，不是全部 config。
  {
    const byFlag = new Map<string, { first: number; lines: Set<number> }>();
    for (const r of facts.reads) {
      const hit = byFlag.get(r.flag);
      if (hit) hit.lines.add(r.line);
      else byFlag.set(r.flag, { first: r.line, lines: new Set([r.line]) });
    }
    for (const [flag, v] of byFlag) {
      if (v.lines.size < 3) continue;
      out.push({ model: 'M19', values: [flag], line: v.first, hint: `开关扇出：${flag} 被 ${v.lines.size} 处读` });
    }
  }
  return out;
}

/** 一条**约束**（组）：同 id 的多行标注＝同一条规矩的多个落点，每行只差角色 */
export interface AnnGroup {
  id: string | null;
  model: string;
  /** 同 id 的标注行**就是**这条约束在本文件的落点表（v3 不再用 at: 写行号） */
  lines: number[];
  roles: Array<{ line: number; role: string | null }>;
}

/** 按 id 归组；没 id 的行自成一组（不参与跨行归并） */
export function groupAnnotations(anns: CtlAnnotation[]): AnnGroup[] {
  const byId = new Map<string, AnnGroup>();
  const solo: AnnGroup[] = [];
  for (const a of anns) {
    const g: AnnGroup = {
      id: a.id ?? null,
      model: a.model,
      lines: [a.line],
      roles: [{ line: a.line, role: a.role ?? null }],
    };
    if (!a.id) {
      solo.push(g);
      continue;
    }
    const cur = byId.get(a.id);
    if (!cur) byId.set(a.id, g);
    else {
      cur.lines.push(a.line);
      cur.roles.push({ line: a.line, role: a.role ?? null });
      if (cur.model !== a.model) cur.model = `${cur.model}/${a.model}`;
    }
  }
  return [...byId.values(), ...solo];
}

// ---------------------------------------------------------------- check

function entryOf(model: string): FrameworkEntry | null {
  return (FRAMEWORK as Record<string, FrameworkEntry | undefined>)[model] ?? null;
}

export function shellCheckFile(root: string, abs: string): ShellCheckReport {
  const rel = path.relative(root, abs).replace(/\\/g, '/');
  const notes: string[] = [];
  let text = '';
  try {
    text = readFileSync(abs, 'utf8');
  } catch {
    return { file: rel, mounted: false, hashStale: false, shellModels: '—', registry: null, registryLine: null, legacyHeader: null, annotations: [], groups: [], undeclared: [], undeclaredTotal: 0, factsCount: 0, notes: ['文件读不到'] };
  }
  const st = shellStatusFor(abs, text);
  const anns = parseCtlAnnotations(text);
  if (!st.mounted && anns.length) {
    // 未登记的文件不收申报：@ctl 行按示例/散文处理（shell.ts 自己的文档注释就是活例子）；要让它生效，先 mount
    notes.push(`标注行 ${anns.length} 条但未登记：不核验、不入库——示例文字不算申报（想启用请 shell mount <文件>）`);
    if (st.legacyHeader) notes.push(`另：文件头 L${st.legacyHeader} 残留 v1 壳块注释——自 v2 起它只是普通注释，纳管看登记表`);
    if (st.error) notes.push(`登记表读不了：${st.error}（${st.registry ?? '—'}）`);
    return { file: rel, mounted: false, hashStale: false, shellModels: '—', registry: st.registry, registryLine: null, legacyHeader: st.legacyHeader, annotations: [], groups: [], undeclared: [], undeclaredTotal: 0, factsCount: 0, notes };
  }
  if (st.error) notes.push(`登记表读不了：${st.error}（${st.registry ?? '—'}）`);
  if (st.mounted && st.versionOld) {
    notes.push(`登记表协议 v${st.registryVersion}（当前协议 v${SHELL_PROTOCOL_VERSION}）：判定不受影响（中央唯一源），跑 sync 把表头升上来`);
  }
  if (st.mounted && st.legacyHeader) notes.push(`文件头 L${st.legacyHeader} 残留 v1 壳块注释：不参与判定，纳管以登记表为准`);
  const { ts: isTs, html: isHtml } = fileExts(rel);
  let facts: ModelFacts | null = null;
  if (isTs || isHtml) {
    try {
      facts = collectFile(rel, text).facts;
    } catch (e) {
      notes.push(`collector 异常：${(e as Error).message.slice(0, 60)}`);
    }
  } else {
    facts = emptyFacts();
  }
  const dig = facts ? digestFacts(rel, facts, text) : [];

  const checks: AnnCheck[] = anns.map((a) => {
    const base = { line: a.line, model: a.model, id: a.id ?? null, role: a.role ?? null, cmd: a.cmd ?? null };
    // 形态缺件／旧语法：最具体的错，先报（后面那几条"形态特征消失"会盖掉真正原因）
    if (a.bad) return { ...base, status: 'bad-syntax', detail: a.bad };
    const entry = entryOf(a.model);
    if (!entry) return { ...base, status: 'unknown-model', detail: '框架里没有这个模型（M01–M20 之外不硬凑）' };
    const triggersHit = entry.trigger.some((re) => re.test(text));
    if (!triggersHit) return { ...base, status: 'drift', detail: `形态特征消失：本文件找不到 ${entry.label} 的任何触发词` };
    if (entry.implemented && facts) {
      const mine = dig.filter((d) => d.model === a.model);
      if (!mine.length) return { ...base, status: 'drift', detail: `对端不齐：本文件没有 ${entry.label} 的结构事实（${entry.opposite}）` };
      return { ...base, status: 'ok', detail: mine[0]!.hint };
    }
    // 待做模型：词法级核验，如实标注
    return { ...base, status: 'ok', detail: '待做模型：词法级核验（结构判定等 collector 落地）' };
  });

  // 同 id 的多行是一条约束的多个落点：**类别必须一致**，否则 id 认领会认错规矩
  for (const g of groupAnnotations(anns)) {
    if (!g.id || !g.model.includes('/')) continue;
    const detail = `${g.id} 的标注行类别不一致（${g.model}），同一条约束只能有一个类别`;
    for (const c of checks) if (c.id === g.id) { c.status = 'drift'; c.detail = detail; }
  }

  // 未覆盖的结构事实＝undeclared（只列不代写）：同模型标注行 ±3 行内视为"这一段有人管"
  const annByModel = new Map<string, CtlAnnotation[]>();
  for (const a of anns) {
    if (!annByModel.has(a.model)) annByModel.set(a.model, []);
    annByModel.get(a.model)!.push(a);
  }
  const covered = (d: FactDigest): boolean => (annByModel.get(d.model) ?? []).some((a) => Math.abs(a.line - d.line) <= 3);
  const undeclaredAll = dig.filter((d) => !covered(d));
  const noId = checks.filter((c) => !c.id).length;
  if (st.mounted && noId) notes.push(`${noId} 条标注没写 ②E 号（写「-」也行）：import 会把 E 号报回来，回填后 preflight 才能按 id 把多行归成一条`);
  if (st.mounted && !st.hashStale) {
    const stray = strayCtlLines(text);
    if (stray.length) notes.push(`${stray.length} 处 @ctl 没被认成申报（L${stray.slice(0, 3).join('/L')}）：标注必须**自成一行**——注释符后第一个字就是 @ctl，到 @ctl-end 为止；行内嵌在代码后面、写在文档注释里的都不算`);
  }
  const idCmd = checks.filter((c) => c.id && c.cmd && /E-\d+/.test(c.cmd) && !c.cmd.includes(c.id)).length;
  if (st.mounted && idCmd) notes.push(`${idCmd} 条标注的 ④命令里的 E 号与 ②id 对不上：那句命令是给人复制去查的，指错了就查到别的规矩上`);
  if (st.mounted && Array.isArray(st.models) && !st.models.length) notes.push('登记条目 models 列表为空：所有 @ctl 视为壳外');
  if (st.mounted && st.models !== 'auto') {
    for (const c of checks) {
      if (c.status === 'ok' && !st.models.includes(c.model as AllModelId)) {
        c.status = 'drift';
        c.detail = `登记表未管理 ${c.model}（models:${st.models.join(',')}）`;
      }
    }
  }

  return {
    file: rel,
    mounted: st.mounted,
    hashStale: st.hashStale,
    shellModels: st.mounted ? (st.models === 'auto' ? 'auto(20)' : st.models.join(',')) : '—',
    registry: st.registry,
    registryLine: st.line,
    legacyHeader: st.legacyHeader,
    annotations: checks,
    groups: groupAnnotations(anns),
    undeclared: undeclaredAll.slice(0, 3),
    undeclaredTotal: undeclaredAll.length,
    factsCount: dig.length,
    notes,
  };
}

// ---------------------------------------------------------------- why（写给"下一个读者"的查详情入口）

export interface WhyCard {
  line: number;
  model: string;
  /** FRAMEWORK 里的模型名与不变量（判定唯一源的原文，不另抄一份） */
  label: string;
  invariant: string;
  opposite: string;
  kind: string;
  implemented: boolean;
  /** ②约束 id ／③这一行的角色 ／④注释里那句命令——**三件原样**，正文不在注释里 */
  id: string | null;
  role: string | null;
  cmd: string | null;
  /** 这条标注落在哪个符号（≠ 别的落点） */
  symbol: string | null;
  /** 现算的核验结果（ok/drift/…） */
  status?: AnnStatus;
  statusDetail?: string;
  /** 同 id 的其它标注行＝这条约束的落点表（不含自己） */
  others: Array<{ line: number; role: string | null }>;
  /** 库里那条约束（按 id 取） */
  stored: StoredConstraint | null;
  /** id 指向库里那条是否存在／模型对不对得上 */
  idCheck: string | null;
  /** 这一行没写 ② 时：按"多数没变化的行＝基准"算出来它**应当**挂哪个号（建议，不写库） */
  suggestId?: string | null;
  suggestHow?: string | null;
}

export interface WhyReport {
  file: string;
  mounted: boolean;
  registry: string | null;
  registryLine: number | null;
  shellModels: string;
  cards: WhyCard[];
  notes: string[];
}

/** 库里那条约束的正文与状态（v3 起**注释不携带正文**，正文只活在这） */
export interface StoredConstraint {
  eid: number;
  name: string;
  type: string;
  model: string | null;
  kind: string | null;
  status: string | null;
  assertion: string | null;
  /** body 优先，其次 statement 字段 */
  body: string;
}

function eidNum(id: string | null | undefined): number | null {
  if (!id) return null;
  const n = Number(/(\d+)/.exec(id)?.[1] ?? '0');
  return n > 0 ? n : null;
}

function storedById(db: SqliteDatabase | null, n: number): StoredConstraint | null {
  if (!db || !n) return null;
  const row = db
    .prepare(
      `SELECT c.eid, c.name, c.type, COALESCE(c.body,'') body,
              (SELECT json_extract(value,'$') FROM element_fields WHERE eid=c.eid AND key='model') model,
              (SELECT json_extract(value,'$') FROM element_fields WHERE eid=c.eid AND key='kind') kind,
              (SELECT json_extract(value,'$') FROM element_fields WHERE eid=c.eid AND key='status') status,
              (SELECT json_extract(value,'$') FROM element_fields WHERE eid=c.eid AND key='assertion') assertion,
              (SELECT json_extract(value,'$') FROM element_fields WHERE eid=c.eid AND key='statement') stmt
       FROM elements c WHERE c.eid = ? AND c.deleted_at IS NULL`,
    )
    .get(n) as { eid: number; name: string; type: string; body: string; model: string | null; kind: string | null; status: string | null; assertion: string | null; stmt: string | null } | undefined;
  if (!row) return null;
  return {
    eid: row.eid,
    name: row.name,
    type: row.type,
    model: row.model,
    kind: row.kind,
    status: row.status,
    assertion: row.assertion,
    body: (row.body || row.stmt || '').trim(),
  };
}

/** 申报行所在符号；没连库＝null */
export function symbolAt(db: SqliteDatabase | null, rel: string, line: number): { eid: number; name: string; ref: string } | null {
  return db ? resolveSymbol(db, rel, line) : null;
}

/** `②E 号` 到底指没指到东西：库里在不在、类型对不对、类别与这行一致不一致 */
function checkId(db: SqliteDatabase | null, a: CtlAnnotation): string | null {
  if (!a.id) return '没写 ②E 号（写「-」也行）：import 会把 E 号报回来，回填后多行才能按 id 归成一条';
  if (!db) return `${a.id}（没连库，查不了这条）`;
  const s = storedById(db, eidNum(a.id) ?? 0);
  if (!s) return `${a.id} 库里查不到（先 import 拿 E 号，或把这一行并进同组那条）`;
  if (s.type !== 'constraint') return `${a.id} 指向的是 ${s.type} 元素，不是约束`;
  if (s.status === 'retired') return `${a.id} 那条已 retired（退场了）：注释还指着它——删这行，或把 ② 换成新那条（别给退场的规矩续命）`;
  if (s.model && s.model !== a.model) return `${a.id} 那条是 ${s.model}，这行写的是 ${a.model}（类别与 id 不一致）`;
  return null;
}

/**
 * `shell why <文件>[:<行>]`：把这行标注**当场翻译给不认识协议的人看**——
 * 类别是什么、这条规矩在库里是哪条（正文在库里）、这一行演什么角色、同一条的其它落点在哪、
 * 现在核验过不过、下一步敲哪句。**注释里的 ④命令指的就是它**（读者不需要先懂 @ctl 这件事）。
 */
export function shellWhy(root: string, abs: string, db: SqliteDatabase | null, line?: number): WhyReport {
  const rel = path.relative(root, abs).replace(/\\/g, '/');
  const notes: string[] = [];
  let text = '';
  try {
    text = readFileSync(abs, 'utf8');
  } catch {
    return { file: rel, mounted: false, registry: null, registryLine: null, shellModels: '—', cards: [], notes: ['文件读不到'] };
  }
  const st = shellStatusFor(abs, text);
  const all = parseCtlAnnotations(text);
  const anns = all.filter((a) => line == null || a.line === line);
  if (!anns.length) {
    notes.push(line != null ? `第 ${line} 行没有申报行（跑 codemap shell why ${rel} 可列本文件全部）` : '本文件没有 @ctl 申报行');
    return { file: rel, mounted: st.mounted, registry: st.registry, registryLine: st.line, shellModels: st.mounted ? (st.models === 'auto' ? 'auto(20)' : st.models.join(',')) : '—', cards: [], notes };
  }
  if (!st.mounted) notes.push('本文件**未纳管**：这些 @ctl 只是示例/散文，不核验、不入库（想生效：codemap shell mount 只往登记表加一条）');
  else if (st.legacyHeader) notes.push(`文件头 L${st.legacyHeader} 残留 v1 壳块注释：已失效，纳管以登记表为准`);
  const rep = shellCheckFile(root, abs);
  const groups = groupAnnotations(all);
  const dl = declaredLite(db);
  const cards: WhyCard[] = anns.map((a) => {
    const entry = entryOf(a.model);
    const chk = rep.annotations.find((c) => c.line === a.line);
    const own = symbolAt(db, rel, a.line);
    const g = a.id ? groups.find((x) => x.id === a.id) : null;
    const adopt = a.id ? null : adoptTarget(db, dl, rel, all, a);
    return {
      line: a.line,
      model: a.model,
      label: entry?.label ?? '（框架外模型）',
      invariant: entry?.invariant ?? 'FRAMEWORK 里没有这个模型——M01–M20 之外不硬凑',
      opposite: entry?.opposite ?? '—',
      kind: entry?.kind ?? '—',
      implemented: entry?.implemented ?? false,
      id: a.id ?? null,
      role: a.role ?? null,
      cmd: a.cmd ?? null,
      symbol: own?.name ?? null,
      status: chk?.status,
      statusDetail: chk?.detail,
      others: (g?.lines ?? [])
        .filter((l) => l !== a.line)
        .map((l) => ({ line: l, role: g?.roles.find((r) => r.line === l)?.role ?? null })),
      stored: storedById(db, eidNum(a.id) ?? 0),
      idCheck: checkId(db, a),
      suggestId: adopt?.id ?? null,
      suggestHow: adopt?.how ?? null,
    };
  });
  return { file: rel, mounted: st.mounted, registry: st.registry, registryLine: st.line, shellModels: st.mounted ? (st.models === 'auto' ? 'auto(20)' : st.models.join(',')) : '—', cards, notes };
}

export function renderShellWhy(rep: WhyReport, budget: number): string {
  const lines: string[] = [];
  lines.push(
    `壳详情 · ${rep.file} · ${rep.mounted ? '已纳管' : '未纳管'}${rep.registry ? `（${rep.registry}${rep.registryLine ? ` L${rep.registryLine}` : ''}）` : ''} · models:${rep.shellModels}`,
  );
  for (const c of rep.cards) {
    lines.push(
      `  L${c.line} ①类别 ${c.model}＝「${c.label}」· kind ${c.kind} · ${c.implemented ? '结构级核验' : '词法级核验（collector 待做）'}｜②id ${c.id ?? '（没写，import 后回填）'}｜③本行角色 ${c.role ?? '（没写）'}${c.symbol ? ` · 落在符号 ${c.symbol}` : ''}`,
    );
    lines.push(`     不变量：${c.invariant}`);
    lines.push(`     对端：${c.opposite}`);
    lines.push(
      c.others.length
        ? `     同一条约束的其它落点（${c.id} 共 ${c.others.length + 1} 行）：${c.others.map((o) => `L${o.line}${o.role ? `=${o.role}` : ''}`).join(' ')}`
        : '     同一条约束的其它落点：没有（这条规矩只有这一处，或别的落点还没标同 id）',
    );
    if (c.status) {
      const mark = c.status === 'ok' ? '✅' : c.status === 'drift' ? '⚠' : '⛔';
      lines.push(`     现核：${mark} ${c.status}${c.statusDetail ? `　← ${c.statusDetail.slice(0, 100)}` : ''}`);
    }
    if (!c.id && c.suggestId) {
      lines.push(`     ②建议：${c.suggestId}（${c.suggestHow}）——跑 codemap shell stamp ${rep.file} 写回，号就固定了`);
    }
    lines.push(c.idCheck ? `     id 核对：⚠ ${c.idCheck}` : `     id 核对：✅ ${c.id} 就是库里那条（类别也对得上）`);
    lines.push(`     正文（注释里不写，只在库里）：${c.stored?.body ? c.stored.body.slice(0, 180) : c.stored ? '（库里这条还没写正文）' : '（库里还没有这条：codemap shell import 入库后把 E 号回填进 ②）'}`);
    if (c.stored) lines.push(`     库里：E-${c.stored.eid} ${c.stored.name} · status:${c.stored.status ?? '—'} · 断言:${c.stored.assertion ?? '无'}`);
    lines.push(`     这行写的命令：${c.cmd ?? '（这条没写 ④命令）'}`);
    lines.push(`     next 改这段前：codemap preflight "${c.symbol ?? '<本行符号>'}"；改完：codemap shell check ${rep.file}`);
  }
  for (const n of rep.notes) lines.push(`  note ${n}`);
  lines.push('说明：@ctl 行是机器协议注释（v3＝类别／E 号／行角色／命令 ＋ @ctl-end）。纳管看项目根 codemap.shell.json；撤回申报＝删这一行；整仓退回无 shell＝codemap shell strip --all（只删整条标注行，不碰业务代码）。');
  const text = lines.join('\n');
  return text.length > budget ? text.slice(0, budget) + `\n…(截断 ${text.length}/${budget})` : text;
}

// ---------------------------------------------------------------- why（按 E 号查：换个入口，同一件事）

export interface WhyEidReport {
  eid: number;
  error: string | null;
  name: string;
  model: string;
  kind: string;
  status: string;
  assertion: string | null;
  body: string;
  /** 落点：库里 sites 字段（v3 起＝同 id 的标注行，含角色） */
  sites: Array<{ file: string; line: number | null; role: string | null; symbol: string | null }>;
  /** 现核：回代码里对账（按文件跑 shell check，只取同 id 的标注行） */
  live: Array<{ file: string; line: number; role: string | null; status: string; detail: string | null }>;
  notes: string[];
}

/** 读一条约束的落点表（sites 字段）；脏数据不抛，按空处理并让 notes 说一句 */
function readSitesField(db: SqliteDatabase, eid: number): WhyEidReport['sites'] {
  const row = db.prepare("SELECT value FROM element_fields WHERE eid = ? AND key = 'sites'").get(eid) as { value: string } | undefined;
  if (!row?.value) return [];
  try {
    const parsed = JSON.parse(row.value) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map((x) => x as { file?: unknown; line?: unknown; role?: unknown; symbol?: unknown })
      .filter((x) => typeof x.file === 'string' && x.file)
      .map((x) => ({
        file: String(x.file),
        line: typeof x.line === 'number' ? x.line : null,
        role: typeof x.role === 'string' ? x.role : null,
        symbol: typeof x.symbol === 'string' ? x.symbol : null,
      }));
  } catch {
    return [];
  }
}

/**
 * `shell why E-9170`：**第二个入口**，答"这条约束在代码里守哪儿"。
 * 注释里的 ④命令用的就是它（E 号不随编辑漂，比 `文件:行` 稳）；落点来自库里 sites，
 * 每个落点再回代码现核一遍（✅/⚠ + 原因），顺手告诉你退场该敲哪两句。
 */
export function shellWhyEid(root: string, db: SqliteDatabase | null, eid: number): WhyEidReport {
  const base: WhyEidReport = { eid, error: null, name: '', model: '', kind: '', status: '', assertion: null, body: '', sites: [], live: [], notes: [] };
  if (!db) return { ...base, error: '没连库' };
  const s = storedById(db, eid);
  if (!s) return { ...base, error: `E-${eid} 库里没有（或已被软删）` };
  if (s.type !== 'constraint') return { ...base, error: `E-${eid} 是 ${s.type} 元素，不是约束` };
  const sites = readSitesField(db, eid);
  const notes: string[] = [];
  if (!sites.length) notes.push('库里没有落点表：这条约束还没被标注行认领——在某行写一条带上这个 E 号的 @ctl，再 codemap shell import');
  const byFile = new Map<string, WhyEidReport['sites']>();
  for (const r of sites) {
    if (!byFile.has(r.file)) byFile.set(r.file, []);
    byFile.get(r.file)!.push(r);
  }
  const live: WhyEidReport['live'] = [];
  for (const file of [...byFile.keys()]) {
    const abs = path.join(root, file);
    if (!existsSync(abs)) {
      notes.push(`${file} 已不在：落点悬空（改登记表/改标注，别留着指空）`);
      continue;
    }
    const rep = shellCheckFile(root, abs);
    const hit = rep.annotations.filter((c) => c.id === `E-${eid}`);
    if (!hit.length) notes.push(`${file} 里已经没有 ${`E-${eid}`} 的标注行：回头跑 codemap shell import 把 sites 对齐（或这就是"撤回申报"的现场）`);
    for (const c of hit) live.push({ file, line: c.line, role: c.role ?? null, status: c.status, detail: c.detail ?? null });
  }
  return {
    ...base,
    name: s.name,
    model: s.model ?? '',
    kind: s.kind ?? '',
    status: s.status ?? '',
    assertion: s.assertion,
    body: s.body,
    sites,
    live,
    notes,
  };
}

export function renderShellWhyEid(rep: WhyEidReport, budget: number): string {
  if (rep.error) return `壳详情 · E-${rep.eid} · ⚠ ${rep.error}`;
  const lines: string[] = [];
  lines.push(`壳详情 · E-${rep.eid}「${rep.name}」· ①类别 ${rep.model || '—'} · ${rep.kind || '—'} · status:${rep.status || '—'} · 断言:${rep.assertion ?? '无'}`);
  lines.push(`  正文（注释里不写，正文只在库里）：${rep.body.slice(0, 300) || '（空）'}`);
  lines.push(`  落点（库里 sites＝同 id 的标注行 ${rep.sites.length} 处）：`);
  for (const r of rep.sites) {
    const lv = rep.live.find((x) => x.file === r.file && x.line === r.line);
    const mark = lv ? (lv.status === 'ok' ? '✅' : lv.status === 'drift' ? '⚠' : '⛔') : '·';
    lines.push(`    ${r.file}:${r.line ?? '?'} 角色 ${r.role ?? '（无）'}${r.symbol ? ` · 符号 ${r.symbol}` : ''}　${mark} ${lv?.status ?? '（代码里没对上这一行）'}${lv?.detail ? ` ← ${lv.detail.slice(0, 70)}` : ''}`);
  }
  for (const n of rep.notes) lines.push(`  note ${n}`);
  lines.push(`next 改这段前：codemap preflight "<落点符号>"；退场：codemap shell strip <文件>（删标注行）→ codemap shell orphans --apply（让库里这条跟着 retired，带 reason）`);
  const text = lines.join('\n');
  return text.length > budget ? text.slice(0, budget) + `\n…(截断 ${text.length}/${budget})` : text;
}

// ---------------------------------------------------------------- mount / unmount / sync（只动登记表，绝不动业务代码文件）

export type MountAction = 'registered' | 'updated' | 'unchanged';

export interface MountResult {
  action: MountAction;
  /** 写了哪张登记表 */
  registry: string;
  /** entry 在登记表里的行号（unchanged 时可能是缓存文本里的行号，拿不到＝null） */
  line: number | null;
  models: 'auto' | AllModelId[];
  /** v1 残留的头部壳块注释行号：纳管不受它影响，只是告知"这里还有一行旧注释" */
  legacyHeader: number | null;
}

/**
 * 纳管＝往登记表加一条 entry。**不写业务代码文件一个字节**（v1 会插一行壳块注释，v2 取消）。
 * models 不给时：已有条目保持原样（改窄/改宽请显式 `--models`），新条目＝auto（管 FRAMEWORK 全 20 模型）。
 */
export function shellMountFile(root: string, abs: string, opts?: { models?: string; keepModels?: boolean }): MountResult {
  const regPath = registryPathFor(root, abs);
  const reg = readOrCreateRegistry(regPath);
  const rel = norm(path.relative(reg.dir, path.resolve(abs)));
  if (!rel || rel.startsWith('..')) throw new Error(`登记不了：${abs} 在登记表目录之外（${reg.dir}）`);
  let legacyHeader: number | null = null;
  try {
    legacyHeader = parseShellBlock(readFileSync(abs, 'utf8'))?.line ?? null;
  } catch {
    legacyHeader = null;
  }
  const want = opts?.models ? (opts.models.trim().toLowerCase() === 'auto' ? 'auto' as const : modelList(opts.models.split(','))) : undefined;
  if (want && Array.isArray(want) && !want.length) throw new Error(`--models 里没有一个合法模型 id（M01–M20）：${opts?.models ?? ''}`);
  const existing = reg.entries.find((e) => e.path.toLowerCase() === rel.toLowerCase());
  if (existing) {
    const models = opts?.keepModels === false ? (want ?? 'auto') : (want ?? existing.models);
    const same = JSON.stringify(models) === JSON.stringify(existing.models);
    const headerStale = reg.version !== SHELL_PROTOCOL_VERSION || reg.framework !== frameworkHash();
    if (same && !headerStale) return { action: 'unchanged', registry: regPath, line: entryLineOf(reg.text, existing.path), models, legacyHeader };
    existing.models = models;
    saveRegistry(reg); // 顺手把表头的协议版本/哈希对齐（同一次写，不多写一遍）
    return { action: same ? 'registered' : 'updated', registry: regPath, line: entryLineOf(readFileSync(regPath, 'utf8'), rel), models, legacyHeader };
  }
  const entry: ShellEntry = { path: rel, models: want ?? 'auto', since: today() };
  reg.entries.push(entry);
  saveRegistry(reg);
  return { action: 'registered', registry: regPath, line: entryLineOf(readFileSync(regPath, 'utf8'), rel), models: entry.models, legacyHeader };
}

/**
 * 退壳＝从登记表删掉这一条。业务代码文件一个字节都不动：
 *   - 文件里的 @ctl 标注行留着（未纳管后按散文处理，想清由人）；
 *   - 已 import 入库的 declared 约束**不受影响**（停用走 supersede）；
 *   - v1 残留的头部壳块注释也留着——它本来就不参与判定了。
 * 再想要，重新 mount 即可。
 */
export function shellUnmountFile(root: string, abs: string): { action: 'unregistered' | 'no-entry'; registry: string | null; line: number | null } {
  const regPath = registryPathFor(root, abs);
  if (!existsSync(regPath)) return { action: 'no-entry', registry: null, line: null };
  const reg = readOrCreateRegistry(regPath);
  const rel = norm(path.relative(reg.dir, path.resolve(abs)));
  const idx = reg.entries.findIndex((e) => e.path.toLowerCase() === rel.toLowerCase());
  if (idx < 0) return { action: 'no-entry', registry: regPath, line: null };
  const line = entryLineOf(reg.text, reg.entries[idx]!.path);
  reg.entries.splice(idx, 1);
  saveRegistry(reg);
  return { action: 'unregistered', registry: regPath, line };
}

/** sync：对账表头的协议版本＋框架哈希（模型表改过时，一张表一次写，不再 N 个代码文件各改一行） */
export function shellSyncFile(root: string, abs: string): { hashStaleBefore: boolean; versionOldBefore: boolean; unknownModels: string[]; registry: string | null } {
  const regPath = registryPathFor(root, abs);
  let text = '';
  try {
    text = readFileSync(abs, 'utf8');
  } catch {
    text = '';
  }
  const anns = parseCtlAnnotations(text);
  const unknown = [...new Set(anns.map((a) => a.model).filter((m) => !entryOf(m)))];
  if (!existsSync(regPath)) return { hashStaleBefore: false, versionOldBefore: false, unknownModels: unknown, registry: null };
  const reg = readOrCreateRegistry(regPath);
  const hashStaleBefore = reg.framework !== frameworkHash();
  const versionOldBefore = reg.version !== SHELL_PROTOCOL_VERSION;
  if (hashStaleBefore || versionOldBefore) saveRegistry(reg); // 只重写表头那几行（升版本+刷哈希）；绝不静默批量——由人跑 sync
  return { hashStaleBefore, versionOldBefore, unknownModels: unknown, registry: regPath };
}

// ---------------------------------------------------------------- import

export interface ImportResult {
  line: number;
  model: string;
  status: 'imported' | 'exists' | 'skip-drift' | 'skip-no-symbol' | 'skip-no-shell' | 'skip-bad-syntax' | 'skip-unknown-model' | 'skip-bad-id' | 'skip-retired';
  detail?: string;
  eid?: number;
  ref?: string;
}

/** 一条约束的落点行：**同 id 的每个标注行**（v3 起"谁在哪一行"由行本身表达，不再用 at: 写行号） */
interface SiteRow {
  file: string;
  line: number | null;
  role: string | null;
  symbol: string | null;
  symbol_eid: number | null;
}

/**
 * 把落点表写进那条约束的 `sites` 字段，并给每个能解析到符号的落点补一条 references 边。
 * 目的：改到"别的落点"（不是写注释那一段）时，preflight 也能把这条约束算成 own 送出来。
 * **按文件整体替换**（v3 的标注行就是这条约束在该文件的全部落点）：v2 时代 at: 留下的偏移行会被换掉，不越积越脏。
 * 边用 INSERT OR IGNORE（幂等，同 M07 那条纪律）。
 */
function attachSites(db: SqliteDatabase, svc: ElementService, eid: number, rows: SiteRow[]): number {
  const curRow = db.prepare('SELECT value FROM element_fields WHERE eid = ? AND key = ?').get(eid, 'sites') as { value: string } | undefined;
  let cur: SiteRow[] = [];
  try {
    const parsed = JSON.parse(curRow?.value ?? '[]') as unknown;
    if (Array.isArray(parsed)) {
      cur = (parsed as Array<{ file?: unknown; line?: unknown; role?: unknown; symbol?: unknown }>)
        .filter((x) => typeof x?.file === 'string' && x.file)
        .map((x) => ({
          file: String(x.file),
          line: typeof x.line === 'number' ? x.line : null,
          role: typeof x.role === 'string' ? x.role : null,
          symbol: typeof x.symbol === 'string' ? x.symbol : null,
          symbol_eid: null,
        }));
    }
  } catch {
    cur = [];
  }
  const files = new Set(rows.map((r) => r.file));
  const kept = cur.filter((x) => !files.has(x.file));
  const key = (s: SiteRow) => `${s.file}:${s.line ?? s.symbol}:${s.role ?? ''}`;
  const merged = [...kept];
  let added = 0;
  for (const r of rows) {
    if (merged.some((x) => key(x) === key(r))) continue;
    merged.push(r);
    added++;
  }
  if (added || kept.length !== cur.length) {
    // 传**数组**给服务层（value 列自己编码）；再 stringify 一次就成"字符串里套 JSON"，读侧得解两层
    svc.upsert({
      eid,
      fields: { sites: merged.sort((a, b) => a.file.localeCompare(b.file) || (a.line ?? 0) - (b.line ?? 0)) },
      authorKind: 'agent',
      origin: 'ai',
    });
  }
  for (const r of rows) {
    if (r.symbol_eid == null) continue;
    db.prepare(`INSERT OR IGNORE INTO relations (src, dst, kind, provenance, status, created_at) VALUES (?, ?, 'references', 'manual', 'active', ?)`).run(
      eid,
      r.symbol_eid,
      new Date().toISOString(),
    );
  }
  return added;
}

/** 一组的落点表：组内每个标注行（各自角色＋所在符号） */
function siteRows(db: SqliteDatabase, rel: string, group: AnnGroup): SiteRow[] {
  return group.lines.map((line) => {
    const role = group.roles.find((r) => r.line === line)?.role ?? null;
    const sym = resolveSymbol(db, rel, line);
    return { file: rel, line, role, symbol: sym?.name ?? null, symbol_eid: sym?.eid ?? null };
  });
}

/**
 * v3 注释**不写正文**，所以"新建一条约束"时正文只能是自动合成的占位：
 * 模型名＋这组标注行的角色，并明说"正文待在库里补"。已有 id 的认领路径不会碰正文。
 */
function synthStatement(entry: FrameworkEntry, g: AnnGroup): string {
  const roles = [...new Set(g.roles.map((r) => r.role).filter((r): r is string => !!r))];
  return `${entry.label}（${roles.join('、') || '标注行'}）——正文待在库里补：注释只写 类别/id/行角色/命令`;
}

function resolveSymbol(db: SqliteDatabase, relPath: string, line: number): { eid: number; name: string; ref: string } | null {
  const row = db
    .prepare(
      `SELECT cl.eid, e.name, e.ref FROM code_locations cl
       JOIN elements e ON e.eid = cl.eid AND e.type = 'code_symbol' AND e.deleted_at IS NULL
       WHERE cl.path = ? AND cl.start_line <= ? AND (cl.end_line IS NULL OR cl.end_line >= ?)
       ORDER BY (COALESCE(cl.end_line, cl.start_line) - cl.start_line) ASC LIMIT 1`,
    )
    .get(relPath, line, line) as { eid: number; name: string; ref: string } | undefined;
  return row ?? null;
}

export function shellImportFile(
  root: string,
  db: SqliteDatabase,
  svc: ElementService,
  abs: string,
): { error?: string; results: ImportResult[] } {
  const rel = path.relative(root, abs).replace(/\\/g, '/');
  const report = shellCheckFile(root, abs);
  if (!report.mounted) return { error: '未纳管（先 codemap shell mount <文件> 登记进登记表，再 import）', results: [] };
  const anns = parseCtlAnnotations(readFileSync(abs, 'utf8'));
  const groups = groupAnnotations(anns);
  const chkOf = (line: number) => report.annotations.find((c) => c.line === line);
  const results: ImportResult[] = [];
  /** 一条结论**按组**给（同 id 的多行是一条约束的多个落点，不该报 N 条） */
  for (const g of groups) {
    const first = g.lines[0]!;
    const badChk = g.lines.map((l) => chkOf(l)).find((c) => c && c.status !== 'ok');
    if (badChk) {
      results.push({
        line: badChk.line,
        model: badChk.model,
        status: badChk.status === 'drift' ? 'skip-drift' : badChk.status === 'unknown-model' ? 'skip-unknown-model' : 'skip-bad-syntax',
        detail: badChk.detail,
      });
      continue;
    }
    const model = chkOf(first)!.model;
    const rows = siteRows(db, rel, g);
    /**
     * ①**写了 ②E 号 ＝ 认领已有那条**（同一条约束的多行不再各建一份）：id 必须指得到约束、类别对得上。
     * ②没写 id → 按 slot 幂等新建。两种情况都把**整组**落点并进那条约束的 `sites`。
     */
    if (g.id) {
      const row = db
        .prepare(
          `SELECT c.eid, c.ref, c.type,
                  (SELECT json_extract(value,'$') FROM element_fields WHERE eid=c.eid AND key='model') model,
                  (SELECT json_extract(value,'$') FROM element_fields WHERE eid=c.eid AND key='status') status
           FROM elements c WHERE c.eid = ? AND c.deleted_at IS NULL`,
        )
        .get(eidNum(g.id) ?? 0) as { eid: number; ref: string | null; type: string; model: string | null; status: string | null } | undefined;
      if (!row || row.type !== 'constraint') {
        results.push({ line: first, model, status: 'skip-bad-id', detail: `②${g.id} 指不到库里的约束（先 import 拿 E 号回填，或改成对的号）` });
        continue;
      }
      if (row.status === 'retired') {
        results.push({ line: first, model, status: 'skip-retired', detail: `②${g.id} 那条已 retired（退场了）：删掉这几行标注，或把 ② 换成新那条——别给退场的规矩续命` });
        continue;
      }
      if (row.model && row.model !== model) {
        results.push({ line: first, model, status: 'skip-bad-id', detail: `②${g.id} 那条是 ${row.model}，这组写的是 ${model}——类别与 id 不一致` });
        continue;
      }
      const added = attachSites(db, svc, row.eid, rows);
      results.push({ line: first, model, status: 'exists', eid: row.eid, ref: row.ref ?? undefined, detail: `按 ②${g.id} 归组：${g.lines.length} 个落点（新＋${added}）` });
      continue;
    }
    /**
     * **没写 ② 时先找"它本该属于的那条"**（用户 2026-10-27 的基准规则：多数没变化的行给基准，
     * 改变化的那一行沿用别人的号；号不换）。找得到就只补落点，绝不另建一条——这才是"改动一行不会把约束拆散"。
     */
    {
      const firstAnn = anns.find((a) => a.line === first);
      if (firstAnn) {
        const adopt = adoptTarget(db, declaredLite(db), rel, anns, firstAnn);
        const target = adopt.id ? declaredLite(db).find((c) => `E-${c.eid}` === adopt.id && c.status !== 'retired') : null;
        if (target) {
          const added = attachSites(db, svc, target.eid, rows);
          results.push({
            line: first,
            model,
            status: 'exists',
            eid: target.eid,
            detail: `②没写：按基准沿用 E-${target.eid}（${adopt.how}）——把这几行的 ② 写成 E-${target.eid}，或跑 codemap shell stamp ${rel}（落点＋${added}）`,
          });
          continue;
        }
      }
    }
    /**
     * **锚点＝组内第一个能解析到符号的标注行**：注释常写在函数/语句**外面**，拿它去 code_locations
     * 可能落在符号范围外（skip-no-symbol），或塌进整文件符号（HTML 的 @top）——"这条规矩管着谁"就丢了。
     */
    const anchor = rows.find((r) => r.symbol_eid != null);
    if (!anchor?.symbol_eid) {
      results.push({ line: first, model, status: 'skip-no-symbol', detail: '组内标注行都不在任何符号范围内（先 codemap extract；或把标注贴近真正受约束的那几行）' });
      continue;
    }
    const entry = entryOf(model)!;
    const r = declareConstraint(svc, db, {
      eid: anchor.symbol_eid,
      kind: entry.kind,
      statement: synthStatement(entry, g),
      author: 'agent',
      model,
      status: 'candidate',
    });
    if (!r) {
      results.push({ line: first, model, status: 'skip-no-symbol', detail: '声明写入失败' });
      continue;
    }
    const added = attachSites(db, svc, r.eid, rows);
    results.push({
      line: first,
      model,
      status: r.created ? 'imported' : 'exists',
      eid: r.eid,
      ref: r.ref,
      detail: r.created
        ? `锚点＝${anchor.symbol}（E-${anchor.symbol_eid}）；把这句回填进每行 ②：${g.lines.map((l) => `L${l}`).join('/')} → E-${r.eid}（落点 ${added}；正文是自动合成的，去库里改）`
        : `幂等命中 E-${r.eid}（落点＋${added}）`,
    });
  }
  return { results };
}

// ---------------------------------------------------------------- strip（还原为无 shell：整行安全删除）

export interface StripResult {
  file: string;
  /** 删掉的行（整行只有一条完整标注） */
  removed: Array<{ line: number; raw: string }>;
  /** 没敢动的（行内嵌 @ctl／旧 v2／缺 @ctl-end）——不代删，列出来给人处理 */
  manual: Array<{ line: number; raw: string; why: string }>;
  /** 写回文件了吗（dry-run 为 false） */
  written: boolean;
}

/**
 * 退出壳的**代码侧**：把完整标注行**整行删掉**（用户 2026-10-27 要求：将来要能还原为无 shell）。
 * 三条全满足才删：①注释符前没有代码；②剥掉注释符后第一个字就是 `@ctl`；③同一行里有 `@ctl-end`。
 * 不满足的**不代删**——静默删＝库里那条还在冒充生效（设计稿 A7 已知未闭），列出来让人决定。
 * 库里那条约束**不会因此消失**：退场另走 `constraints supersede E-xxx --reason "…"`。
 */
export function stripAnnotations(root: string, abs: string, opts?: { dryRun?: boolean }): StripResult {
  const rel = path.relative(root, abs).replace(/\\/g, '/');
  const res: StripResult = { file: rel, removed: [], manual: [], written: false };
  let text = '';
  try {
    text = readFileSync(abs, 'utf8');
  } catch {
    res.manual.push({ line: 0, raw: '', why: '文件读不到' });
    return res;
  }
  const lines = text.split(/\r?\n/);
  const stray = new Set(strayCtlLines(text));
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!;
    if (!raw.includes('@ctl')) continue;
    const body = stripComment(raw).trim();
    // 旧 v2 语法（带正文＋键值）：形态与 v3 不同，不代删（重写或手工删，别让机器猜边界）
    if (/^@ctl\s*:/.test(body)) {
      res.manual.push({ line: i + 1, raw: raw.trim(), why: '旧 v2 语法（带正文/键值）：strip 不代删——重写成 v3，或手工删这一行' });
      continue;
    }
    if (body.startsWith('@ctl') && COMMENT_HEAD_RE.test(raw)) {
      if (body.includes(CTL_END)) {
        res.removed.push({ line: i + 1, raw: raw.trim() });
      } else {
        res.manual.push({ line: i + 1, raw: raw.trim(), why: `缺结束标记 ${CTL_END}：这一行到哪结束不确定，不代删` });
      }
      continue;
    }
    // 其余只在"像一条标注、却放错位置"时报（散文里提到 @ctl 不算——否则满屏假警报）
    if (/^\s*\*/.test(raw)) continue; // 文档块续行里的示例：不是标注
    const inlineLike = !COMMENT_HEAD_RE.test(raw) || stray.has(i + 1);
    if (inlineLike && raw.includes(CTL_END)) {
      res.manual.push({ line: i + 1, raw: raw.trim(), why: '不像整行标注（行内嵌在代码后面/前面还有别的字）：不代删，手处理' });
    }
  }
  if (res.removed.length && !opts?.dryRun) {
    const drop = new Set(res.removed.map((r) => r.line));
    writeFileSync(abs, lines.filter((_, i) => !drop.has(i + 1)).join('\n'), 'utf8');
    res.written = true;
  }
  return res;
}

export function renderStrip(results: StripResult[], dryRun: boolean): string {
  const rm = results.reduce((s, r) => s + r.removed.length, 0);
  const man = results.reduce((s, r) => s + r.manual.length, 0);
  const lines: string[] = [`壳还原 · ${results.length} 文件 · ${dryRun ? '预演（一个字节都没写）' : '已写'} · 删标注 ${rm} 行 · 需手处理 ${man} 处`];
  for (const r of results) {
    lines.push(`  ${r.file} · 删 ${r.removed.length}${r.written ? '（已写回）' : ''}`);
    for (const m of r.manual) lines.push(`    ✋ L${m.line} ${m.why}：${m.raw.slice(0, 70)}`);
  }
  lines.push('next 代码侧删完：库里没人认领的声明用 codemap shell orphans --apply 退场（retired 带 reason）；退登记 codemap shell unmount --all');
  return lines.join('\n');
}

// ---------------------------------------------------------------- stamp（把库里的编号写回标注行；以"多数没变化的行"作基准）

/** 库里 declared 约束的轻量视图（编号 ↔ 模型 ↔ 落点），stamp/adopt 共用一份 */
interface DeclaredLite {
  eid: number;
  model: string | null;
  status: string | null;
  sites: Array<{ file: string; line: number | null }>;
}

function declaredLite(db: SqliteDatabase | null): DeclaredLite[] {
  if (!db) return [];
  const rows = db
    .prepare(
      `SELECT c.eid,
              (SELECT json_extract(value,'$') FROM element_fields WHERE eid=c.eid AND key='model') model,
              (SELECT json_extract(value,'$') FROM element_fields WHERE eid=c.eid AND key='status') status,
              (SELECT value FROM element_fields WHERE eid=c.eid AND key='sites') sites
       FROM elements c
       WHERE c.type='constraint' AND c.deleted_at IS NULL
         AND (SELECT json_extract(value,'$') FROM element_fields WHERE eid=c.eid AND key='basis')='declared'`,
    )
    .all() as Array<{ eid: number; model: string | null; status: string | null; sites: string | null }>;
  return rows.map((r) => {
    let sites: DeclaredLite['sites'] = [];
    try {
      const parsed = JSON.parse(r.sites ?? '[]') as unknown;
      if (Array.isArray(parsed)) sites = parsed.map((s) => s as { file?: unknown; line?: unknown }).filter((s) => typeof s.file === 'string').map((s) => ({ file: String(s.file), line: typeof s.line === 'number' ? s.line : null }));
    } catch {
      sites = [];
    }
    return { eid: r.eid, model: r.model, status: r.status, sites };
  });
}

export interface AdoptResult {
  id: string | null;
  how: string;
}

/**
 * **给一行标注找它该挂的那条约束**（用户 2026-10-27 定的基准规则）：
 *   "以多数没变化的行作为基准 id，改变化的行沿用其他行的 id；id 不变——除非整条约束被打散不存在了。"
 *
 * 判据按确定性从强到弱：
 *   ①已有 ② 且那条现役、类别也对得上 → 不动（这就是"多数没变化的行"里的那一行）；
 *   ②库里 sites 里记着**这一行**（以前标过、只是 ② 被删掉/改坏）→ 沿用它；
 *   ③同文件里**最近**的带号标注且落在同一符号（或 12 行内）、类别一致、候选唯一 → 沿用（多数基准）；
 *   都不满足 → 返回 null，**不猜**（宁可让人 import 建一条，也不乱并）。
 */
export function adoptTarget(db: SqliteDatabase | null, dl: DeclaredLite[], file: string, anns: CtlAnnotation[], ann: CtlAnnotation): AdoptResult {
  const live = dl.filter((c) => c.status !== 'retired');
  const modelOk = (c: DeclaredLite) => !c.model || c.model === ann.model;
  if (ann.id) {
    const own = live.find((c) => `E-${c.eid}` === ann.id && modelOk(c));
    if (own) return { id: ann.id, how: '已有 ② 且现役（不动）' };
  }
  // ② sites 精确命中本行
  const bySite = live.filter((c) => modelOk(c) && c.sites.some((s) => s.file === file && s.line === ann.line));
  if (bySite.length === 1) return { id: `E-${bySite[0]!.eid}`, how: '库里 sites 记着这一行（以前就挂在它下面）' };
  // ③ 同一符号／邻近的带号标注（多数基准）
  const cands = anns
    .filter((a) => a.id && a.line !== ann.line && !a.bad)
    .map((a) => {
      const c = live.find((x) => `E-${x.eid}` === a.id && modelOk(x));
      if (!c) return null;
      const d = Math.abs(a.line - ann.line);
      const s1 = db ? resolveSymbol(db, file, ann.line) : null;
      const s2 = db ? resolveSymbol(db, file, a.line) : null;
      /**
       * **整文件符号（HTML 的 `@top`）不算"同一符号"**：2026-10-27 实测教训——
       * web2d 内嵌脚本的所有行都落在 `@top` 里，于是"同符号"退化成"同文件"，
       * 一个 91 行外的键读被并进另一条键的构造规则里。整文件符号时只认"紧邻（≤3 行）"。
       */
      const whole = (s?: { name: string } | null): boolean => !s || /^@top$/i.test(s.name);
      const sameSymbol = !!s1 && !!s2 && s1.eid === s2.eid && !whole(s1);
      return { id: a.id!, dist: d, sameSymbol, at: a.line };
    })
    .filter((x): x is { id: string; dist: number; sameSymbol: boolean; at: number } => !!x)
    /**
     * 采纳门槛（2026-10-27 两次收紧后的落定值）：**同符号且 12 行内**，或**紧邻 8 行内**。
     * 教训链：①只按"同文件最近"→ 把 91 行外的另一个键读并进了键构造；②收到"紧邻 3 行"→ 又把
     * "相邻函数里的一行"挤掉了（真实用法：改完 s1 再改 s2，两处隔 5 行）。8 行是实测的折中。
     */
    .filter((x) => (x.sameSymbol && x.dist <= 12) || x.dist <= 8)
    // @ctl M05 E-9634 选出最近 · codemap shell why E-9634 @ctl-end
    .sort((a, b) => a.dist - b.dist);
  if (cands.length) {
    const best = cands[0]!;
    const tie = cands[1] && cands[1].dist === best.dist && cands[1].id !== best.id;
    if (!tie) {
      return { id: best.id, how: `${best.sameSymbol ? '同一符号' : '邻近'}的带号标注 L${best.at}（多数没变化的行＝基准）` };
    }
  }
  return { id: null, how: '找不到唯一基准（同文件最近候选打平／没有候选）——先 codemap shell import 建一条，或人工写 ②' };
}

export interface StampChange {
  file: string;
  line: number;
  from: string;
  to: string;
  how: string;
}

export interface StampResult {
  file: string;
  changes: StampChange[];
  /** 已经是基准编号的行数 */
  unchanged: number;
  /** 没动的（形态坏／找不到唯一基准） */
  skipped: Array<{ line: number; reason: string }>;
  written: boolean;
}

/**
 * `codemap shell stamp <文件…|--all> [--dry-run]`：**按库里的编号覆盖标注行的 ②**（一次性归一，也随时可跑）。
 * 只改"编号那两处"（② 与 ④命令里的 E 号），正文/角色/缩进/结束标记原样保留；形态不完整的行不碰。
 * 判据全靠 adoptTarget：多数没变化的行给出基准，少数变化的行被拉回同一个号；找不到唯一基准就跳过并说原因。
 */
export function stampFile(root: string, db: SqliteDatabase | null, abs: string, opts?: { dryRun?: boolean }): StampResult {
  const rel = path.relative(root, abs).replace(/\\/g, '/');
  const res: StampResult = { file: rel, changes: [], unchanged: 0, skipped: [], written: false };
  let text = '';
  try {
    text = readFileSync(abs, 'utf8');
  } catch {
    res.skipped.push({ line: 0, reason: '文件读不到' });
    return res;
  }
  const lines = text.split(/\r?\n/);
  const anns = parseCtlAnnotations(text);
  const dl = declaredLite(db);
  for (const a of anns) {
    if (a.bad) {
      res.skipped.push({ line: a.line, reason: `标注形态不完整：${a.bad}` });
      continue;
    }
    const t = adoptTarget(db, dl, rel, anns, a);
    if (!t.id) {
      res.skipped.push({ line: a.line, reason: t.how });
      continue;
    }
    if (a.id === t.id) {
      res.unchanged++;
      continue;
    }
    const raw = lines[a.line - 1];
    const at = raw ? raw.indexOf('@ctl') : -1;
    const endAt = raw ? raw.lastIndexOf(CTL_END) : -1;
    if (!raw || at < 0 || endAt < 0) {
      res.skipped.push({ line: a.line, reason: '这一行结构对不上（拿不到 @ctl…@ctl-end 的边界），不代改' });
      continue;
    }
    // 只换编号两处，别的原样（缩进、注释符、角色、结束标记之后的收尾都保留）
    lines[a.line - 1] = `${raw.slice(0, at)}@ctl ${a.model} ${t.id} ${a.role ?? '（角色待补）'} · codemap shell why ${t.id} ${CTL_END}${raw.slice(endAt + CTL_END.length)}`;
    res.changes.push({ file: rel, line: a.line, from: a.id ?? '（无）', to: t.id, how: t.how });
  }
  if (res.changes.length && !opts?.dryRun) {
    writeFileSync(abs, lines.join('\n'), 'utf8');
    res.written = true;
  }
  return res;
}

export function renderStamp(results: StampResult[], dryRun: boolean): string {
  const changed = results.reduce((s, r) => s + r.changes.length, 0);
  const unchanged = results.reduce((s, r) => s + r.unchanged, 0);
  const skipped = results.reduce((s, r) => s + r.skipped.length, 0);
  const lines: string[] = [
    `编号覆盖 · ${results.length} 文件 · ${dryRun ? '预演（一个字节都没写）' : changed ? '已写' : '无需写'} · 改写 ${changed} 行 · 已是最新 ${unchanged} 行 · 待人工 ${skipped} 行`,
  ];
  for (const r of results) {
    if (!r.changes.length && !r.skipped.length) continue;
    lines.push(`  ${r.file}${r.written ? '（已写回）' : ''}`);
    for (const c of r.changes) lines.push(`    ✎ L${c.line} ${c.from} → ${c.to}（${c.how}）`);
    for (const s of r.skipped) lines.push(`    · L${s.line} 跳过：${s.reason}`);
  }
  if (changed && !dryRun) lines.push('next 编号改过之后跑 codemap shell import <文件>（把落点表对齐），再 codemap shell check 复核');
  else if (changed) lines.push('next 真写去掉 --dry-run；写完 codemap shell import + check');
  else lines.push('next 编号已经全是基准：不必再动（改代码时**保留每行原有的 ②**，号就不会换）');
  return lines.join('\n');
}

// ---------------------------------------------------------------- orphans（库里声明的规矩 vs 代码里的标注：谁已经没人认领）

export interface OrphanSite {
  file: string;
  line: number | null;
  role: string | null;
}

export interface OrphanRow {
  eid: number;
  name: string;
  model: string;
  kind: string;
  status: string;
  /** 库里记的落点（sites 字段） */
  sites: OrphanSite[];
  /** 每个落点文件现在什么情况，以及该文件里**指着这条 E 号**的标注行 */
  files: Array<{ file: string; state: 'mounted' | 'unmounted' | 'gone' | 'unreadable'; alive: Array<{ line: number; role: string | null }> }>;
  /**
   * alive＝标注还在且行号对得上；moved＝标注还在但行号漂了（sites 该重写）；
   * unbackfilled＝落点那行还有标注、但 ② 还写着 `-`（import 后没回填）——**绝不能当成"没人认领"去退场**；
   * orphan＝纳管文件里已找不到指着这条的标注（＝申报被删/被 strip，库里这条没人认领）；
   * unannotated＝从来没经由标注申报过（MCP constraint_declare 直接建的，靠调用送达，壳不管它）；
   * retired＝已退场；unknown＝落点文件全不在/读不到，判不了（不猜）。
   */
  verdict: 'alive' | 'moved' | 'unbackfilled' | 'orphan' | 'unannotated' | 'retired' | 'unknown';
  detail: string;
}

/**
 * 找"库里声明的规矩 ↔ 代码里的标注"对不上的那些（**另一半**：删标注后库里那条还在冒充生效）。
 * 判据只看一件事：这条约束的 ②E 号**还在它的落点文件里出现吗**；行号变了算 moved，不算丢。
 * 只读、不猜：文件不在了/读不到 → unknown，绝不当成"没人认领"。
 */
export function findOrphanDeclared(root: string, db: SqliteDatabase | null): OrphanRow[] {
  if (!db) return [];
  const rows = db
    .prepare(
      `SELECT c.eid, c.name,
              (SELECT json_extract(value,'$') FROM element_fields WHERE eid=c.eid AND key='model') model,
              (SELECT json_extract(value,'$') FROM element_fields WHERE eid=c.eid AND key='kind') kind,
              (SELECT json_extract(value,'$') FROM element_fields WHERE eid=c.eid AND key='status') status,
              (SELECT json_extract(value,'$') FROM element_fields WHERE eid=c.eid AND key='file') file
       FROM elements c
       WHERE c.type='constraint' AND c.deleted_at IS NULL
         AND (SELECT json_extract(value,'$') FROM element_fields WHERE eid=c.eid AND key='basis')='declared'
       ORDER BY c.eid`,
    )
    .all() as Array<{ eid: number; name: string; model: string | null; kind: string | null; status: string | null; file: string | null }>;
  /** 每个文件的解析结果缓存：byId（②E号 → 标注行）＋ byLine（行 → 这条标注，用来识别"还没回填 E 号"） */
  interface FileAnns {
    byId: Map<string, Array<{ line: number; role: string | null }>>;
    byLine: Map<number, { id: string | null; model: string; role: string | null }>;
  }
  const annCache = new Map<string, FileAnns>();
  const annsOf = (file: string): FileAnns | null => {
    const hit = annCache.get(file);
    if (hit) return hit;
    let text = '';
    try {
      text = readFileSync(path.join(root, file), 'utf8');
    } catch {
      return null;
    }
    const byId = new Map<string, Array<{ line: number; role: string | null }>>();
    const byLine = new Map<number, { id: string | null; model: string; role: string | null }>();
    for (const a of parseCtlAnnotations(text)) {
      byLine.set(a.line, { id: a.id ?? null, model: a.model, role: a.role ?? null });
      if (!a.id) continue;
      if (!byId.has(a.id)) byId.set(a.id, []);
      byId.get(a.id)!.push({ line: a.line, role: a.role ?? null });
    }
    const v: FileAnns = { byId, byLine };
    annCache.set(file, v);
    return v;
  };
  const out: OrphanRow[] = [];
  for (const r of rows) {
    const sites = readSitesField(db, r.eid) as OrphanSite[];
    const files: OrphanRow['files'] = [];
    const seen = new Set<string>();
    for (const s of sites) {
      if (seen.has(s.file)) continue;
      seen.add(s.file);
      const abs = path.join(root, s.file);
      if (!existsSync(abs)) {
        files.push({ file: s.file, state: 'gone', alive: [] });
        continue;
      }
      const st = shellStatusFor(abs);
      const anns = annsOf(s.file);
      if (!anns) {
        files.push({ file: s.file, state: 'unreadable', alive: [] });
        continue;
      }
      files.push({ file: s.file, state: st.mounted ? 'mounted' : 'unmounted', alive: anns.byId.get(`E-${r.eid}`) ?? [] });
    }
    const alive = files.flatMap((f) => f.alive);
    const row: OrphanRow = { eid: r.eid, name: r.name, model: r.model ?? '', kind: r.kind ?? '', status: r.status ?? '', sites, files, verdict: 'unknown', detail: '' };
    if ((r.status ?? '') === 'retired') {
      row.verdict = 'retired';
      row.detail = '已 retired（退场了）：不再送达，也不必再管';
    } else if (!sites.length) {
      // 没有落点表＝这条从来没经由标注申报过。但有人可能是"手写了 ②E 号、还没 import"——
      // 去它所在文件里看一眼：有标注→在位（只是 sites 空，跑 import 补表）；没有→unannotated（壳不管，别乱退）
      const file = (r.file ?? '').replace(/\\/g, '/');
      const abs = file ? path.join(root, file) : '';
      const hit = abs && existsSync(abs) ? (annsOf(file)?.byId.get(`E-${r.eid}`) ?? []) : [];
      if (hit.length) {
        row.files = [{ file, state: shellStatusFor(abs).mounted ? 'mounted' : 'unmounted', alive: hit }];
        row.verdict = 'alive';
        row.detail = `标注在（${hit.map((a) => `L${a.line}`).join(' ')}）但库里 sites 空：跑 codemap shell import ${file} 把落点表补上`;
      } else {
        row.verdict = 'unannotated';
        row.detail = '从未经由 @ctl 标注申报过（不是"标注丢了"）：靠调用送达那类，壳不管它';
      }
    } else if (!alive.length) {
      // 落点那行**还有标注、但 ② 还写着「-」**（import 后没回填）：这不是"没人认领"，
      // 退场会把刚建的那条误杀 —— 单列一档，只提醒回填。
      const unbackfilled: string[] = [];
      for (const s of sites) {
        const anns = s.file ? annsOf(s.file) : null;
        if (!anns || s.line == null) continue;
        const at = anns.byLine.get(s.line);
        if (at && !at.id) unbackfilled.push(`${s.file}:${s.line}`);
      }
      const judges = files.filter((f) => f.state === 'mounted' || f.state === 'unmounted');
      if (unbackfilled.length) {
        row.verdict = 'unbackfilled';
        row.detail = `落点那行还有标注、但 ② 还写着「-」（${unbackfilled.join(' , ')}）：**先回填 E-${r.eid}**，别当"没人认领"去退场`;
      } else if (!judges.length) {
        row.detail = `落点文件都不在了或读不到（${files.map((f) => `${f.file}:${f.state}`).join(' , ')}）：判不了，不猜`;
      } else {
        row.verdict = 'orphan';
        const mountedN = judges.filter((f) => f.state === 'mounted').length;
        row.detail = `${judges.length} 个落点文件里**没有一行 ${`E-${r.eid}`} 的标注**（其中纳管 ${mountedN} 个）——申报被删了，库里这条已没人认领`;
      }
    } else {
      const want = new Set(sites.map((s) => `${s.file}:${s.line ?? ''}`));
      const get = new Set(files.flatMap((f) => f.alive.map((a) => `${f.file}:${a.line}`)));
      const sameSet = get.size === want.size && [...get].every((k) => want.has(k));
      row.verdict = sameSet ? 'alive' : 'moved';
      row.detail = sameSet
        ? `标注都在原位（${alive.length} 行）`
        : `标注还在但行号/条数变了：库里 L${sites.map((s) => s.line ?? '?').join('/L')} → 现 L${alive.map((a) => a.line).join('/L')}（改代码就会漂，sites 该重写）`;
    }
    out.push(row);
  }
  return out;
}

export interface OrphanFixResult {
  retired: OrphanRow[];
  resited: OrphanRow[];
  skipped: Array<{ eid: number; hint: string }>;
}

/**
 * 把"另一半"真正补上（`codemap shell orphans --apply`）：
 *   - **orphan**（纳管文件里已没有指着它的标注）→ 置 `retired` 并留 reason/时间/操作者，**不删数据、不删断言文件**；
 *   - **moved**（标注还在、行号漂了）→ 按现有标注重写 `sites` 并补 references 边；
 *   - 落点文件全都不在纳管表里的 orphan 默认**不动**（unmount 的旧纪律：退登记不碰已入库约束），要动显式 `--unmanaged`。
 */
export function applyOrphanFixes(
  root: string,
  db: SqliteDatabase,
  svc: ElementService,
  rows: OrphanRow[],
  opts?: { includeUnmanaged?: boolean },
): OrphanFixResult {
  const out: OrphanFixResult = { retired: [], resited: [], skipped: [] };
  const iso = new Date().toISOString();
  for (const r of rows) {
    if (r.verdict === 'moved') {
      const rowsToWrite: SiteRow[] = [];
      for (const f of r.files) {
        for (const a of f.alive) {
          const sym = resolveSymbol(db, f.file, a.line);
          rowsToWrite.push({ file: f.file, line: a.line, role: a.role, symbol: sym?.name ?? null, symbol_eid: sym?.eid ?? null });
        }
      }
      attachSites(db, svc, r.eid, rowsToWrite);
      out.resited.push(r);
      continue;
    }
    if (r.verdict !== 'orphan') continue;
    if (r.files.some((f) => f.state === 'unreadable')) {
      out.skipped.push({ eid: r.eid, hint: '有落点文件读不到：先别退，回头看一眼再跑' });
      continue;
    }
    const anyMounted = r.files.some((f) => f.state === 'mounted');
    if (!anyMounted && !opts?.includeUnmanaged) {
      out.skipped.push({ eid: r.eid, hint: `落点文件都不在纳管表里（${r.files.map((f) => f.file).join(',')}）：要一并退场加 --unmanaged` });
      continue;
    }
    const res = svc.upsert({
      eid: r.eid,
      authorKind: 'agent',
      origin: 'ai',
      fields: {
        status: { value: 'retired' },
        supersede_reason: { value: `annotation-missing：E-${r.eid} 的标注行在落点文件里已找不到（codemap shell orphans --apply @ ${iso.slice(0, 10)}）` },
        superseded_at: { value: iso },
        superseded_by: { value: 'agent' },
        shell_orphan: { value: true },
      },
    });
    if (!res.ok) out.skipped.push({ eid: r.eid, hint: `写入失败：${(res as { hint?: string }).hint ?? 'unknown'}` });
    else out.retired.push(r);
  }
  return out;
}

export function renderOrphans(rows: OrphanRow[], fix: OrphanFixResult | null, budget: number): string {
  const n = (v: OrphanRow['verdict']) => rows.filter((r) => r.verdict === v).length;
  const lines: string[] = [
    `声明↔标注对账 · 扫 ${rows.length} 条 declared · 在位 ${n('alive')} · 行漂 ${n('moved')} · 待回填 ${n('unbackfilled')} · **没人认领 ${n('orphan')}** · 未标注 ${n('unannotated')} · 已退场 ${n('retired')} · 判不了 ${n('unknown')}`,
  ];
  for (const r of rows) {
    if (r.verdict === 'alive' || r.verdict === 'retired') {
      if (r.verdict === 'alive' && /sites 空/.test(r.detail)) lines.push(`  · E-${r.eid} ${r.kind || '—'} · ${r.detail}`);
      continue;
    }
    const mark = r.verdict === 'orphan' ? '⚠' : r.verdict === 'moved' ? '↔' : '·';
    lines.push(`  ${mark} E-${r.eid} ${r.kind || '—'}${r.model ? ` ${r.model}` : ''} · status:${r.status || '—'} · ${r.detail}`);
  }
  if (fix) {
    lines.push(
      `--apply：退场 ${fix.retired.length} 条${fix.retired.length ? `（${fix.retired.map((r) => `E-${r.eid}`).join(' ')}）` : ''} · 重写落点 ${fix.resited.length} 条 · 跳过 ${fix.skipped.length} 条`,
    );
    for (const s of fix.skipped) lines.push(`  · 跳过 E-${s.eid}：${s.hint}`);
  } else if (n('orphan') + n('moved') + n('unbackfilled')) {
    lines.push('next 真处理：codemap shell orphans --apply（orphan→retired 带 reason；moved→按现有标注重写 sites）；「待回填」先补 ② 再 shell import；落点文件都已退登记还要一并动加 --unmanaged');
  } else {
    lines.push('next 没有对不上的：库里的声明都有代码里的标注认领着');
  }
  const text = lines.join('\n');
  return text.length > budget ? text.slice(0, budget) + `\n…(截断 ${text.length}/${budget})` : text;
}

// ---------------------------------------------------------------- hotspots（覆盖率该往哪儿补：热点清单）

export interface Hotspot {
  file: string;
  /** 本文件里"有结构事实但没有标注"的条数（补一条标注就能覆盖一条） */
  undeclared: number;
  /** **其中非 M04（守卫-使用）的条数**——M04 是 incidental 守卫，补它≈刷数字（2026-10-27 实测：cli/server 的缺口全是它） */
  semantic: number;
  /** 近 N 天 git 改动次数（热度；取不到 git 时为 0） */
  commits: number;
  /** 已有生效标注条数 */
  annotated: number;
  /** 排序分＝semantic × log2(1+commits) —— 只用来排队，不是评分 */
  score: number;
}

/**
 * `codemap shell hotspots`：覆盖率回填该从哪儿开始（**只列不写**）。
 * 判据＝「未标注的结构事实数 × 近 N 天改动频次」：改得勤、事实多、又没标的文件排前面。
 * 刻意不按"约束条数"排——约束多但没人改的文件，补标注的收益接近 0（只是把数字刷上去）。
 */
export function findAnnotationHotspots(root: string, opts?: { days?: number; limit?: number; maxFiles?: number }): Hotspot[] {
  const days = opts?.days ?? 30;
  const limit = opts?.limit ?? 20;
  const maxFiles = opts?.maxFiles ?? 120;
  /** 一次 git log 取全部文件的改动次数（不要每文件跑一次 git） */
  const commits = new Map<string, number>();
  try {
    /**
     * git 报的是**仓根相对**路径，而这里要的是**项目根相对**（本项目嵌在 D:\DSH-workspace 仓里）——
     * 直接拿 `dsh-CodeMap-MCP/src/x.ts` 去配 `src/x.ts` 会全部落空（K514 同族，2026-10-27 实测：全部 0 分）。
     */
    const top = execFileSync('git', ['-C', root, 'rev-parse', '--show-toplevel'], { encoding: 'utf8', timeout: 15000 }).trim();
    const prefix = top ? norm(path.relative(top, path.resolve(root))) : '';
    const out = execFileSync('git', ['-C', root, 'log', `--since=${days}.days`, '--name-only', '--pretty=format:'], {
      encoding: 'utf8',
      timeout: 20000,
    });
    for (const line of out.split(/\r?\n/)) {
      let p = line.trim().replace(/\\/g, '/');
      if (!p) continue;
      if (prefix && p.startsWith(`${prefix}/`)) p = p.slice(prefix.length + 1);
      commits.set(p, (commits.get(p) ?? 0) + 1);
    }
  } catch {
    /* 没有 git 也能排（commits=0） */
  }
  const reg = readRegistryAt(root);
  const mounted = new Set((reg?.entries ?? []).map((e) => norm(e.path)));
  const candidates = new Set<string>(mounted);
  try {
    const tracked = execFileSync('git', ['-C', root, 'ls-files'], { encoding: 'utf8', timeout: 15000 })
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter((s) => CODE_EXT.test(s));
    for (const f of tracked.slice(0, 4000)) candidates.add(f);
  } catch {
    /* 无 git：只看登记表 */
  }
  const rows: Hotspot[] = [];
  let scanned = 0;
  for (const file of [...candidates].sort()) {
    if (scanned >= maxFiles) break;
    // 测试/夹具不补标注：那里的"结构事实"多半是刻意造出来的样本，补了只会污染卡片
    if (/(^|\/)tests?\//i.test(file)) continue;
    const abs = path.join(root, file);
    if (!existsSync(abs)) continue;
    let rep: ShellCheckReport;
    try {
      rep = shellCheckFile(root, abs);
    } catch {
      continue;
    }
    scanned++;
    const annotated = rep.annotations.filter((a) => a.status === 'ok').length;
    if (!rep.undeclaredTotal) continue;
    const c = commits.get(norm(file)) ?? 0;
    // semantic＝非 M04 的未标注事实数：M04 是"先判后用"的 incidental 守卫，补它只是刷数字
    let semantic = 0;
    try {
      const text = readFileSync(path.join(root, file), 'utf8');
      const dig = digestFacts(norm(file), collectFile(norm(file), text).facts, text);
      semantic = dig.filter((d) => d.model !== 'M04' && !rep.annotations.some((a) => a.model === d.model && Math.abs(a.line - d.line) <= 3)).length;
    } catch {
      semantic = 0;
    }
    rows.push({
      file: norm(file),
      undeclared: rep.undeclaredTotal,
      semantic,
      commits: c,
      annotated,
      score: Math.round(semantic * Math.log2(1 + c) * 10) / 10,
    });
  }
  // @ctl M05 E-9637 入选排序 · codemap shell why E-9637 @ctl-end
  return rows.sort((a, b) => b.score - a.score || b.semantic - a.semantic).slice(0, limit);
}

export function renderHotspots(rows: Hotspot[], opts: { days: number; limit: number }, budget: number): string {
  const totalFacts = rows.reduce((s, r) => s + r.undeclared, 0);
  const lines: string[] = [
    `标注热点（近 ${opts.days} 天改动 × 未标注事实，取前 ${opts.limit}）· ${rows.length} 个文件 · 合计待覆盖事实 ${totalFacts} 条`,
  ];
  for (const r of rows) {
    lines.push(`  ${String(r.score).padStart(6)} = ${String(r.semantic).padStart(3)} 语义事实 × 近${opts.days}天 ${String(r.commits).padStart(2)} 改 · ${r.file}（已有标注 ${r.annotated}；未标注合计 ${r.undeclared}，其中 M04 守卫 ${r.undeclared - r.semantic} 条不单列）`);
  }
  lines.push('next 只补前几名、只补"即将触碰的那一段"：shell mount <文件> → 写 @ctl → shell check → shell import（不追全量；M04 那种"先判后用"的守卫不补＝不为数字刷标注）');
  const text = lines.join('\n');
  return text.length > budget ? text.slice(0, budget) + `\n…(截断 ${text.length}/${budget})` : text;
}

// ---------------------------------------------------------------- 正文待补（"备注齐"的唯一判据）

/** 占位标记：`shell import` 建条时写的那句占位（正文没补时长得像这样） */
export const PLACEHOLDER_MARK = '正文待在库里补';

export interface UnfilledRow {
  eid: number;
  name: string;
  site: string;
}

/**
 * 哪些申报约束**还没有正文**（2026-10-27 深夜，用户口径："填完备注要有"）。
 *
 * 判据＝`statement` 为空或带占位标记（`shell import` 只写占位，正文要人/AI 另补）。
 * **不看 `body`**：约束的正文本来就住在 `statement` 里，`body` 是长文补充——早先我拿 body 判，
 * 结果 36 条里 25 条其实早有正文却被记成 0（这个错值得记：判据要贴在真字段上）。
 * 退场（retired）的不算——它已经不在生效集合里。
 */
export function findUnfilledDeclared(db: SqliteDatabase): { total: number; unfilled: UnfilledRow[] } {
  const rows = db
    .prepare(
      `SELECT e.eid, e.name,
              COALESCE((SELECT json_extract(value,'$') FROM element_fields WHERE eid=e.eid AND key='statement'),'') stmt,
              COALESCE((SELECT json_extract(value,'$') FROM element_fields WHERE eid=e.eid AND key='status'),'') status,
              COALESCE((SELECT value FROM element_fields WHERE eid=e.eid AND key='sites'),'[]') sites
         FROM elements e
        WHERE e.type='constraint' AND e.deleted_at IS NULL
          AND (SELECT json_extract(value,'$') FROM element_fields WHERE eid=e.eid AND key='basis')='declared'
        ORDER BY e.eid`,
    )
    .all() as Array<{ eid: number; name: string; stmt: string; status: string; sites: string }>;
  const live = rows.filter((r) => r.status !== 'retired');
  const unfilled = live
    .filter((r) => !String(r.stmt).trim() || String(r.stmt).includes(PLACEHOLDER_MARK))
    .map((r) => {
      let site = '';
      try {
        const s = JSON.parse(r.sites) as Array<{ file: string; line: number }>;
        if (s?.length) site = `${s[0]!.file}:${s[0]!.line}`;
      } catch {
        /* 坏 sites 不影响计数 */
      }
      return { eid: r.eid, name: r.name, site };
    });
  return { total: live.length, unfilled };
}

export function renderUnfilled(r: { total: number; unfilled: UnfilledRow[] }, budget: number): string {
  const lines = [`正文待补 · ${r.unfilled.length}/${r.total} 条申报约束没有正文（占位 statement 或空）`];
  for (const u of r.unfilled.slice(0, 20)) lines.push(`  E-${u.eid} ${String(u.name).slice(0, 24)}${u.site ? ` @ ${u.site}` : ''}`);
  if (r.unfilled.length > 20) lines.push(`  …另 ${r.unfilled.length - 20} 条`);
  lines.push('next 正文＝这条规矩到底要求什么（一句话，别抄代码）：codemap constraints restate E-号 --statement "…"');
  const text = lines.join('\n');
  return text.length > budget ? text.slice(0, budget) + `\n…(截断)` : text;
}

// ---------------------------------------------------------------- 文件收集（CLI 用）

const CODE_EXT = /\.(ts|tsx|js|jsx|mjs|cjs|html|css|py)$/i;

export function shellChangedFiles(root: string): string[] {
  try {
    // git 报的是**仓根相对**路径，而 root 是**项目根**——本项目嵌在 D:\DSH-workspace 仓里，
    // 两者不同（`dsh-CodeMap-MCP/src/...` vs `src/...`）。2026-10-26 实测：直接 path.join(root, s)
    // 全部 existsSync 失败 → `shell check --changed` 静默返回空，收尾闸等于没跑。
    const top = execFileSync('git', ['-C', root, 'rev-parse', '--show-toplevel'], { encoding: 'utf8', timeout: 15000 }).trim();
    const base = top || root;
    const out = execFileSync('git', ['-C', root, 'diff', '--name-only', 'HEAD'], { encoding: 'utf8', timeout: 15000 });
    const un = execFileSync('git', ['-C', root, 'ls-files', '--others', '--exclude-standard'], { encoding: 'utf8', timeout: 15000 });
    return [...new Set([...out.split('\n'), ...un.split('\n')])]
      .map((s) => s.trim())
      .filter((s) => s && CODE_EXT.test(s))
      .map((s) => path.relative(root, path.resolve(base, s)).replace(/\\/g, '/'))
      .filter((rel) => rel && !rel.startsWith('..') && existsSync(path.join(root, rel)));
  } catch {
    return [];
  }
}

/**
 * `--mounted`／`--registered` 的文件清单来源：**登记表**（不再扫文件头注释、也不再需要 db）。
 * 登记表就在项目根那一个文件里；条目指向的文件已删除＝dangling，如实报出来不静默留档。
 */
export function shellRegisteredFiles(root: string): { registry: string | null; paths: string[]; dangling: string[]; note: string | null } {
  const reg = readRegistryAt(root);
  if (!reg) {
    const err = loadRegistryFile(path.join(path.resolve(root), SHELL_REGISTRY_FILE)).error;
    return { registry: null, paths: [], dangling: [], note: err ?? `项目根没有 ${SHELL_REGISTRY_FILE}（跑 codemap shell mount <文件> 建第一张）` };
  }
  const paths: string[] = [];
  const dangling: string[] = [];
  for (const e of reg.entries) {
    const abs = path.join(reg.dir, e.path);
    if (existsSync(abs)) paths.push(norm(path.relative(root, abs)));
    else dangling.push(e.path);
  }
  return { registry: reg.file, paths, dangling, note: null };
}

/** 旧名保留（CLI/测试里一直在用） */
export const shellMountedFiles = shellRegisteredFiles;

// ---------------------------------------------------------------- 渲染（紧凑文本，D24）

export function renderShellCheck(reports: ShellCheckReport[], budget: number): string {
  const lines: string[] = [];
  let okN = 0;
  let driftN = 0;
  let otherN = 0;
  for (const r of reports) {
    const mounted = r.mounted ? (r.hashStale ? '已纳管·登记表过期（跑 sync）' : '已纳管') : '未纳管';
    const where = r.mounted ? `登记表 ${r.registry ?? '—'}${r.registryLine ? ` L${r.registryLine}` : ''}` : '登记表里没这一条';
    lines.push(`壳核验 · ${r.file} · ${mounted} · ${where} · models:${r.shellModels} · 标注 ${r.annotations.length} · 结构事实 ${r.factsCount}`);
    // 一组先报：同 id 多行＝一条约束的多个落点（每行只是角色不同）
    for (const g of r.groups.filter((x) => x.lines.length > 1)) {
      const roles = g.roles.map((x) => `L${x.line}${x.role ? `=${x.role}` : ''}`).join(' ');
      lines.push(`  ▣ ${g.id ?? '（无 id）'} ${g.model} 一条约束 ${g.lines.length} 行：${roles}`);
    }
    for (const a of r.annotations) {
      if (a.status === 'ok') okN++;
      else if (a.status === 'drift') driftN++;
      else otherN++;
      const tag = `${a.id ? `${a.id} ` : ''}${a.role ? `${a.role} ` : ''}`;
      lines.push(`  ${a.status === 'ok' ? '✅' : a.status === 'drift' ? '⚠' : '⛔'} L${a.line} ${a.model}${tag ? `〔${tag.trim()}〕` : ''}${a.detail ? `　← ${a.detail.slice(0, 110)}` : ''}`);
    }
    for (const d of r.undeclared) {
      lines.push(`  ▸ 未标注 ${d.model} L${d.line} ${d.values.filter(Boolean).slice(0, 3).join('/')}　${d.hint}（只列不代写）`);
    }
    if (r.undeclaredTotal > r.undeclared.length) lines.push(`  ▸ 另 ${r.undeclaredTotal - r.undeclared.length} 条未展开`);
    for (const n of r.notes) lines.push(`  note ${n}`);
  }
  lines.push(`汇总：ok ${okN} · drift ${driftN} · 其他 ${otherN} · undeclared ${reports.reduce((s, r) => s + r.undeclaredTotal, 0)}`);
  lines.push('next ok→`codemap shell import` 入库(candidate)；drift→改代码或改标注行；undeclared 只补即将触碰的段落；未纳管→`codemap shell mount <文件>`（只写登记表，不动代码）');
  lines.push('写法（v3，一行四件＋结束标记）：`@ctl <Mxx> <E号|-> <这一行的角色> · codemap shell why <E号> @ctl-end`——正文不进注释；同一条约束跨 N 行就写 N 行同 E 号');
  lines.push('还原：`codemap shell strip <文件…|--all>` 整行删标注（只删完整标注行，不碰业务代码）；退登记 `codemap shell unmount`');
  const text = lines.join('\n');
  return text.length > budget ? text.slice(0, budget) + `\n…(截断 ${text.length}/${budget})` : text;
}

export function renderShellImport(results: ImportResult[], file: string): string {
  const imported = results.filter((r) => r.status === 'imported').length;
  const exists = results.filter((r) => r.status === 'exists').length;
  const skipped = results.length - imported - exists;
  const lines = [`壳入库 · ${file} · 新建 ${imported} · 幂等命中 ${exists} · 跳过 ${skipped}`];
  for (const r of results) {
    if (r.status === 'imported' || r.status === 'exists') lines.push(`  ${r.status === 'imported' ? '✔' : '↩'} L${r.line} ${r.model} E-${r.eid}`);
    else lines.push(`  ✂ L${r.line} ${r.model} ${r.status}${r.detail ? `：${r.detail.slice(0, 70)}` : ''}`);
  }
  lines.push('next constraint_verify 核抽取认领；断言与反向自验走设计稿 §4');
  return lines.join('\n');
}
