/**
 * AI 身份探测：这次改动是「哪个 agent 壳」用「哪个模型、什么思考深度」跑的。
 *
 * 为什么单独一个模块：agent 不一样，探测代码就不一样。豆包把模型选择写在前端日志里；
 * WorkBuddy 把模型写在会话记录、把思考深度写在请求日志；别的 agent（Claude Code、Cursor…）
 * 可能只肯暴露环境变量。这里做成「适配器 + 通用通道」：
 *   - 通用通道：CODEMAP_AI_* 环境变量 / CLI 显式参数（任何 agent 都能用）
 *   - WorkBuddy 适配器：请求日志的 `Sending request: … model=… reasoning_effort=…`
 *     （这次实发值）> 会话 jsonl 的 requestModelId/requestModelName（键与显示名）
 *     > CODEBUDDY_CURRENT_MODEL_ID（只有模型 id）
 *   - 豆包适配器：读 sdk_storage/log/saman_frontend_*.log 的 mode_select_state_change
 *   - 兜底：豆包 localStorage 的 mode_select_value（只有模型键，没有思考深度）
 * 探测不到就返回「未标注」，不猜。
 *
 * 两个壳装在同一台机器上是常态：所以「这次是谁」不在适配器里互相判，而是收成一张渠道表
 * （CHANNELS + resolveChannel，见文件下半部）一次判完——适配器只声明自己的标记、只取自己的值。
 */

import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs';
import { join } from 'node:path';

export const UNKNOWN = '未标注';

export interface AiIdentity {
  /** 壳的显示名，如「豆包（办公模式）」 */
  agent: string;
  /** 壳的稳定 key，如 doubao-office */
  agentKey: string;
  /** 壳的版本，如 2.37.16；探测不到为空 */
  agentVersion: string;
  /** 模型显示名，如 DeepSeek V4.1 Flash */
  model: string;
  /** 模型键，如 person-deepseek-v4-1-flash-261017 */
  modelKey: string;
  /** 思考深度显示，如 max（7，最高） */
  effort: string;
  /** 思考深度原值，如 7 */
  effortRaw: string;
  /** 这条身份从哪来：env / doubao:frontend-log / doubao:local-storage / doubao:not-found / unknown */
  source: string;
  /** 探测过程中的提示（不阻断，供 CLI 打印） */
  notes: string[];
}

export interface DetectOptions {
  /** 会话 id（豆包：按它过滤前端日志；WorkBuddy：定位 <id>.jsonl）；不传各自从环境变量取 */
  chatId?: string;
  /** 豆包测试用：覆盖日志目录 */
  logDir?: string;
  /** 豆包测试用：覆盖 localStorage 目录 */
  localStorageDir?: string;
  /** WorkBuddy 测试用：覆盖用户目录（默认 WORKBUDDY_CONFIG_DIR 或 ~/.workbuddy） */
  workbuddyDir?: string;
  /** WorkBuddy 测试用：覆盖请求日志根目录（默认 <workbuddyDir>/logs） */
  workbuddyLogDir?: string;
}

const EFFORT_LEVELS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
const EFFORT_CN: Record<string, string> = {
  none: '关闭',
  minimal: '极简',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '更高',
  max: '最高',
};

const emptyIdentity = (): AiIdentity => ({
  agent: UNKNOWN,
  agentKey: '',
  agentVersion: '',
  model: UNKNOWN,
  modelKey: '',
  effort: UNKNOWN,
  effortRaw: '',
  source: 'unknown',
  notes: [],
});

/** 把平台的 reasoning_effort 原值变成人话：数字 1..7 按 7 档映射，字符串已知档位直接标中文 */
export function normalizeEffort(raw: string | null | undefined): { effort: string; effortRaw: string } {
  const s = (raw ?? '').trim();
  if (!s) return { effort: UNKNOWN, effortRaw: '' };
  // 已经是人话（带中文括号）就别再包一层
  if (s.includes('（')) return { effort: s, effortRaw: s };
  if (/^\d+$/.test(s)) {
    const n = Number(s);
    const level = EFFORT_LEVELS[n - 1];
    if (level) {
      const cn = EFFORT_CN[level];
      return { effort: `${level}（${s}，${cn}）`, effortRaw: s };
    }
    return { effort: s, effortRaw: s };
  }
  const lower = s.toLowerCase();
  if ((EFFORT_LEVELS as readonly string[]).includes(lower)) {
    return { effort: `${lower}（${EFFORT_CN[lower]}）`, effortRaw: s };
  }
  return { effort: s, effortRaw: s };
}

/** 模型键 → 显示名。已知的写死；未知的保留键，别硬翻译成错名字 */
export function displayModelName(key: string | null | undefined, hint?: string | null): string {
  const h = (hint ?? '').trim();
  const k = (key ?? '').trim();
  const known: Array<[RegExp, string]> = [
    [/^person-deepseek-v4-1-flash-/i, 'DeepSeek V4.1 Flash'],
    [/^person-deepseek-v4-pro-/i, 'DeepSeek V4 Pro'],
    [/^person-deepseek-v4-flash-/i, 'DeepSeek V4 Flash'],
    // WorkBuddy 用的是不加前缀的模型 id（日志里 model= / 会话里 requestModelId）
    [/^deepseek-v4\.1-flash$/i, 'DeepSeek V4.1 Flash'],
    [/^deepseek-v4\.1-pro$/i, 'DeepSeek V4 Pro'],
    [/^deepseek-v4-flash$/i, 'DeepSeek V4 Flash'],
  ];
  // 两个壳对同一个模型写两套名字（person-deepseek-v4-1-flash-261017 / DeepSeek-V4.1-Flash）：
  // 先把已知的都收成一个名字，账上才比得起来；未知的才退回平台给的名字
  const candidates = [k, h.toLowerCase()].filter(Boolean);
  for (const [re, name] of known) if (candidates.some((s) => re.test(s))) return name;
  return h || k || UNKNOWN;
}

/** 从一行日志里抠出 `"after":{...}` 或 `"meta":{...}` 的 JSON 对象（不依赖整行是合法 JSON） */
function extractObject(line: string, marker: string): Record<string, string> | null {
  const mi = line.indexOf(marker);
  if (mi < 0) return null;
  const start = line.indexOf('{', mi + marker.length);
  if (start < 0) return null;
  let depth = 0;
  let end = -1;
  for (let i = start; i < line.length; i++) {
    const c = line[i];
    if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth === 0) {
        end = i + 1;
        break;
      }
    }
  }
  if (end < 0) return null;
  try {
    const parsed = JSON.parse(line.slice(start, end)) as Record<string, unknown>;
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') out[k] = String(v);
    }
    return out;
  } catch {
    return null;
  }
}

function lastMatch(text: string, re: RegExp): string {
  let out = '';
  for (const m of text.matchAll(re)) out = m[1] ?? '';
  return out;
}

/**
 * 纯函数：从豆包前端日志文本里解析最后一次模型/思考深度选择。
 * 只有 mode_select_state_change 的 `after` 才是「切换后」；`before` 是旧值，不能拿。
 */
export function parseDoubaoLog(text: string, chatId?: string): { modelKey: string; effortRaw: string; modelName: string; agentVersion: string } | null {
  let hit: { modelKey: string; effortRaw: string } | null = null;
  for (const line of text.split(/\r?\n/)) {
    if (!line.includes('mode_select_state_change') && !line.includes('on_mode_select_value_show')) continue;
    if (chatId && line.includes('mode_select_state_change')) {
      const hasChat = line.includes(`"chat_id":"${chatId}"`) || line.includes(`"current_chat_id":"${chatId}"`);
      if (!hasChat) continue;
    }
    let obj: Record<string, string> | null = null;
    if (line.includes('mode_select_state_change')) obj = extractObject(line, '"after":');
    if (!obj && line.includes('on_mode_select_value_show')) obj = extractObject(line, '"meta":');
    if (!obj) continue;
    const modelKey = (obj.model_item_key ?? obj.legacy_mode_select_value ?? '').trim();
    const effortRaw = (obj.reasoning_effort ?? '').trim();
    if (modelKey) hit = { modelKey, effortRaw };
  }
  if (!hit) return null;
  return {
    modelKey: hit.modelKey,
    effortRaw: hit.effortRaw,
    modelName: lastMatch(text, /"model_name":"([^"]+)"/g),
    agentVersion: lastMatch(text, /inner_pc_version\\?"?:\s*\\?"([^"\\]+)/g),
  };
}

function readTail(file: string, maxBytes = 4 * 1024 * 1024): string {
  const size = statSync(file).size;
  const start = Math.max(0, size - maxBytes);
  return readChunk(file, start, size - start);
}

function readChunk(file: string, start: number, len: number): string {
  const fd = openSync(file, 'r');
  try {
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, start);
    return buf.toString('utf8');
  } finally {
    closeSync(fd);
  }
}

/**
 * 本会话的 mode_select_state_change 往往在日志中段（日志 128MB 才轮转）。
 * 只读尾部 4MB 会漏；从文件尾按 2MB 向前找「本会话 id + 事件名」同块出现，
 * 命中后把窗口前后各放宽 128KB（事件行可能跨块边界）。
 */
function readChatWindow(file: string, chatId?: string, maxBytes = 8 * 1024 * 1024): string {
  const size = statSync(file).size;
  if (!chatId) return readTail(file, maxBytes);
  const chunkSize = 2 * 1024 * 1024;
  let end = size;
  while (end > 0) {
    const start = Math.max(0, end - chunkSize);
    const text = readChunk(file, start, end - start);
    if (text.includes(chatId) && text.includes('mode_select_state_change')) {
      const wStart = Math.max(0, start - 128 * 1024);
      const wEnd = Math.min(size, end + 128 * 1024);
      return readChunk(file, wStart, wEnd - wStart);
    }
    end = start;
  }
  return readTail(file, maxBytes);
}

function newestLog(dir: string): string | null {
  try {
    const files = readdirSync(dir)
      .filter((f) => /^saman_frontend_.*\.log$/i.test(f))
      .map((f) => join(dir, f))
      .map((p) => ({ p, m: statSync(p).mtimeMs }))
      .sort((a, b) => b.m - a.m);
    return files[0]?.p ?? null;
  } catch {
    return null;
  }
}

function doubaoAgent(): { agent: string; agentKey: string } {
  const name = (process.env.DOUBAO_OFFICE_AGENT_NAME ?? '').trim();
  if (name === 'doubao_moa') return { agent: '豆包（办公模式）', agentKey: 'doubao-office' };
  return { agent: name ? `豆包（${name}）` : '豆包', agentKey: 'doubao-office' };
}

function doubaoLocalAppData(): string {
  return (process.env.LOCALAPPDATA ?? '').trim();
}

/** 兜底：豆包 localStorage 的 mode_select_value（只有模型键，思考深度拿不到） */
function readDoubaoLocalStorageModelKey(dir: string): string | null {
  try {
    const files = readdirSync(dir)
      .filter((f) => f.endsWith('.ldb') || f.endsWith('.log'))
      .map((f) => join(dir, f));
    for (const file of files) {
      try {
        const text = readFileSync(file).toString('utf8');
        const idx = text.indexOf('mode_select_value');
        if (idx < 0) continue;
        const m = text.slice(idx, idx + 240).match(/person-[a-z0-9-]+/);
        if (m) return m[0];
      } catch {
        // 被豆包进程占用就读不了，跳过；不为了兜底去抢锁
      }
    }
  } catch {
    // 目录不存在
  }
  return null;
}

/** 豆包适配器：日志优先，localStorage 兜底；两者都没有也返回「豆包 · 未标注」，不冒充 unknown */
/** 豆包的进程标记：办公模式注入 DOUBAO_OFFICE_AGENT_NAME / MCP_VM_CONVERSATION_ID（正向证据） */
function isDoubaoMarked(): boolean {
  return Boolean((process.env.DOUBAO_OFFICE_AGENT_NAME ?? '').trim()) || Boolean((process.env.MCP_VM_CONVERSATION_ID ?? '').trim());
}

/** 本机装了豆包（弱证据：只有目录，回答不了「这次是不是它」） */
function doubaoInstalled(): boolean {
  const localAppData = doubaoLocalAppData();
  return Boolean(localAppData && existsSync(join(localAppData, 'Doubao')));
}

function detectDoubao(opts: DetectOptions): AiIdentity | null {
  // 这里只认豆包自己的证据，不引用别的壳：是不是豆包由渠道表（resolveChannel）判，判完才轮到取值
  const localAppData = doubaoLocalAppData();
  if (!isDoubaoMarked() && !doubaoInstalled()) return null;

  const base = doubaoAgent();
  const notes: string[] = [];
  // 豆包办公模式给 agent 注入了 MCP_VM_CONVERSATION_ID；没有 --chat 时拿它当本会话
  const chatId = opts.chatId ?? ((process.env.MCP_VM_CONVERSATION_ID ?? '').trim() || undefined);
  if (!opts.chatId && chatId) notes.push(`会话 id 取自 MCP_VM_CONVERSATION_ID=${chatId}`);
  const logDir = opts.logDir ?? (localAppData ? join(localAppData, 'Doubao', 'User Data', 'sdk_storage', 'log') : '');
  if (logDir) {
    const log = newestLog(logDir);
    if (log) {
      try {
        const text = readChatWindow(log, chatId);
        const parsed = parseDoubaoLog(text, chatId);
        if (parsed) {
          if (!parsed.agentVersion) {
            // 版本号常在日志别处；窗口里没有就补读一小段尾部
            parsed.agentVersion = lastMatch(readTail(log, 1024 * 1024), /inner_pc_version\\?"?:\s*\\?"([^"\\]+)/g);
          }
          const effort = normalizeEffort(parsed.effortRaw);
          return {
            ...base,
            agentVersion: parsed.agentVersion,
            model: displayModelName(parsed.modelKey, parsed.modelName),
            modelKey: parsed.modelKey,
            effort: effort.effort,
            effortRaw: effort.effortRaw,
            source: 'doubao:frontend-log',
            notes,
          };
        }
        notes.push('豆包前端日志里没找到本会话的 mode_select_state_change');
      } catch (e) {
        notes.push(`读豆包前端日志失败：${(e as Error).message}`);
      }
    } else {
      notes.push('没找到 saman_frontend_*.log');
    }
  }

  const lsDir = opts.localStorageDir ?? (localAppData ? join(localAppData, 'Doubao', 'User Data', 'Default', 'Local Storage', 'leveldb') : '');
  const modelKey = lsDir ? readDoubaoLocalStorageModelKey(lsDir) : null;
  if (modelKey) {
    return {
      ...base,
      agentVersion: '',
      model: displayModelName(modelKey),
      modelKey,
      effort: UNKNOWN,
      effortRaw: '',
      source: 'doubao:local-storage',
      notes: [...notes, 'localStorage 只有模型键；思考深度未标注'],
    };
  }

  return {
    ...base,
    agentVersion: '',
    model: UNKNOWN,
    modelKey: '',
    effort: UNKNOWN,
    effortRaw: '',
    source: 'doubao:not-found',
    notes: [...notes, '豆包适配器没拿到模型/思考深度'],
  };
}

// ───────────────────────────── WorkBuddy ─────────────────────────────
//
// 和豆包的差异（同一个问题，值藏在三个不同的地方）：
//   | 值            | 豆包                                  | WorkBuddy                                      |
//   | agent/版本    | DOUBAO_OFFICE_AGENT_NAME + 日志版本号  | WORKBUDDY_APP_VERSION / WORKBUDDY_APP_NAME      |
//   | 模型键        | 日志 mode_select_state_change.after    | 请求日志 model=  / 会话 requestModelId          |
//   | 模型显示名    | 日志 model_name                        | 会话 requestModelName                          |
//   | 思考深度      | 日志 reasoning_effort（数字 1..7）      | 请求日志 reasoning_effort=high（这次实发值）    |
//   | 会话 id       | MCP_VM_CONVERSATION_ID                 | CODEBUDDY_SESSION_ID / CLAUDE_SESSION_ID        |
//
// 只读「这次请求的实发值」：localStorage 的 cb-newtask:model 也带 reasoningEffort，
// 但它是「下一次新任务选什么」，而且 leveldb 的块是 snappy 压缩的（要自带解码器才读得到）。
// 拿「下一次」冒充「这一次」不如留「未标注」。

/** 进程环境里的 WorkBuddy 壳标记：认进程，不认磁盘 */
export function isWorkBuddy(): boolean {
  const e = process.env;
  return (
    (e.CLIENT_INFO_PLATFORM ?? '').trim() === 'WorkBuddy' ||
    Boolean((e.WORKBUDDY_APP_NAME ?? '').trim()) ||
    Boolean((e.WORKBUDDY_APP_VERSION ?? '').trim()) ||
    (e.CODEBUDDY_HOST ?? '').trim() === 'workbuddy-desktop'
  );
}

/** WorkBuddy 用户目录：WORKBUDDY_CONFIG_DIR 优先，否则 ~/.workbuddy */
function workbuddyHome(): string {
  const env = (process.env.WORKBUDDY_CONFIG_DIR ?? '').trim();
  if (env) return env;
  const home = (process.env.USERPROFILE ?? process.env.HOME ?? '').trim();
  return home ? join(home, '.workbuddy') : '';
}

/** 请求日志一行里能拿到的全部：`Sending request: agent=cli, model=…, requestId=…, stream=true, reasoning_effort=high, url=…` */
export interface WorkbuddyRequestLogHit {
  /** 运行时 agent（cli），壳仍是 WorkBuddy；拿不到为空 */
  agent: string;
  /** 模型 id，如 deepseek-v4.1-flash */
  modelKey: string;
  /** 思考深度原值，如 high；这一行没有就是空串（思考关闭或未暴露），不填默认档 */
  effortRaw: string;
  /** 日志行首时间戳 `YYYY/MM/DD HH:MM:SS`，用来在多个日志文件之间挑最新的那条 */
  at: string;
}

/** 纯函数：从日志文本里解析最后一条模型请求行 */
export function parseWorkbuddyRequestLog(text: string): WorkbuddyRequestLogHit | null {
  let hit: WorkbuddyRequestLogHit | null = null;
  for (const line of text.split(/\r?\n/)) {
    if (!line.includes('Sending request:')) continue;
    const modelKey = /(?:^|[,\s])model=([^,\s]+)/.exec(line)?.[1] ?? '';
    if (!modelKey) continue;
    hit = {
      agent: /(?:^|[,\s])agent=([^,\s]+)/.exec(line)?.[1] ?? '',
      modelKey,
      effortRaw: /(?:^|[,\s])reasoning_effort=([A-Za-z0-9_-]+)/.exec(line)?.[1] ?? '',
      at: /\[(\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}:\d{2})/.exec(line)?.[1] ?? '',
    };
  }
  return hit;
}

/** 纯函数：从会话 jsonl 文本里取最后一个请求模型（键 + 显示名） */
export function parseWorkbuddySession(text: string): { modelKey: string; modelName: string } | null {
  const modelKey = lastMatch(text, /"requestModelId":"([^"]+)"/g);
  const modelName = lastMatch(text, /"requestModelName":"([^"]+)"/g);
  if (!modelKey && !modelName) return null;
  return { modelKey, modelName };
}

/** logs/ 下最近的日期目录里、按 mtime 最新的几个日志文件；最近那天有日志就不再翻更早的 */
function workbuddyLogFiles(root: string, maxDays = 2, maxFiles = 10): string[] {
  const picked: Array<{ p: string; m: number }> = [];
  try {
    const days = readdirSync(root, { withFileTypes: true })
      .filter((d) => d.isDirectory() && /^\d{4}-\d{2}-\d{2}$/.test(d.name))
      .map((d) => d.name)
      .sort()
      .reverse()
      .slice(0, maxDays);
    for (const day of days) {
      const dd = join(root, day);
      const files = readdirSync(dd)
        .filter((f) => f.toLowerCase().endsWith('.log'))
        .map((f) => join(dd, f));
      for (const p of files) {
        try {
          picked.push({ p, m: statSync(p).mtimeMs });
        } catch {
          // 正被写或已轮转，跳过
        }
      }
      if (picked.length) break;
    }
  } catch {
    return [];
  }
  return picked.sort((a, b) => b.m - a.m).slice(0, maxFiles).map((o) => o.p);
}

/** 多个日志文件里取「时间戳最新」的那条请求行：主进程日志与工作区日志会各写一份 */
function readWorkbuddyRequestLog(files: string[]): WorkbuddyRequestLogHit | null {
  let best: WorkbuddyRequestLogHit | null = null;
  for (const f of files) {
    let hit: WorkbuddyRequestLogHit | null = null;
    try {
      hit = parseWorkbuddyRequestLog(readTail(f, 2 * 1024 * 1024));
    } catch {
      continue;
    }
    if (!hit) continue;
    if (!best || (hit.at && (!best.at || hit.at > best.at))) best = hit;
  }
  return best;
}

/** projects/<工作区 slug>/<sessionId>.jsonl：按文件名找，不猜 slug 的拼法 */
function findWorkbuddySessionFile(projectsDir: string, sessionId: string): string | null {
  if (!sessionId) return null;
  const name = `${sessionId}.jsonl`;
  try {
    for (const d of readdirSync(projectsDir, { withFileTypes: true })) {
      if (!d.isDirectory()) continue;
      const p = join(projectsDir, d.name, name);
      if (existsSync(p)) return p;
    }
  } catch {
    // 目录不存在
  }
  return null;
}

/** WorkBuddy 取值：请求日志 > 会话记录 > 环境变量；谁在用我由渠道表判，这里只管取值 */
function detectWorkbuddy(opts: DetectOptions): AiIdentity | null {
  const base = {
    agent: 'WorkBuddy',
    agentKey: 'workbuddy',
    agentVersion: (process.env.WORKBUDDY_APP_VERSION ?? '').trim(),
  };
  const notes: string[] = [];
  const home = (opts.workbuddyDir ?? workbuddyHome()).trim();
  const sessionId = (opts.chatId ?? process.env.CODEBUDDY_SESSION_ID ?? process.env.CLAUDE_SESSION_ID ?? '').trim();

  // 1. 请求日志：这次请求真正发出去的 model + reasoning_effort
  let logHit: WorkbuddyRequestLogHit | null = null;
  const logRoot = opts.workbuddyLogDir ?? (home ? join(home, 'logs') : '');
  if (logRoot) {
    const files = workbuddyLogFiles(logRoot);
    if (files.length) {
      logHit = readWorkbuddyRequestLog(files);
      if (!logHit) notes.push('请求日志里没有 Sending request 行（可能还没发过模型请求）');
    } else {
      notes.push(`没找到请求日志（${join(logRoot, 'YYYY-MM-DD', '*.log')}）`);
    }
  }

  // 2. 会话记录：模型键与显示名（日志只有 model= 这种 id）
  let sess: { modelKey: string; modelName: string } | null = null;
  if (home) {
    const file = findWorkbuddySessionFile(join(home, 'projects'), sessionId);
    if (file) {
      try {
        sess = parseWorkbuddySession(readTail(file, 1024 * 1024));
      } catch (e) {
        notes.push(`读会话记录失败：${(e as Error).message}`);
      }
    } else if (sessionId) {
      notes.push(`没找到会话记录 ${sessionId}.jsonl`);
    }
  }

  // 3. 环境变量：每会话注入，只有模型 id，没有思考深度
  const envModelKey = (process.env.CODEBUDDY_CURRENT_MODEL_ID ?? '').trim();

  const modelKey = logHit?.modelKey || sess?.modelKey || envModelKey;
  const model = displayModelName(modelKey, sess?.modelName);
  const effort = normalizeEffort(logHit?.effortRaw);
  let source = 'workbuddy:not-found';
  if (logHit) source = 'workbuddy:request-log';
  else if (sess) source = 'workbuddy:session';
  else if (envModelKey) source = 'workbuddy:env';

  if (logHit?.agent && logHit.agent !== 'workbuddy') notes.push(`请求日志里的运行时 agent=${logHit.agent}（壳仍是 WorkBuddy）`);
  if (logHit && !logHit.effortRaw) notes.push('这条请求没有 reasoning_effort：思考关闭或未暴露，思考深度未标注');
  if (!logHit && sess) notes.push('只拿到会话里的模型；思考深度只认请求日志的实发值，未标注');
  if (!modelKey) notes.push('WorkBuddy 适配器没拿到模型/思考深度');

  return {
    ...base,
    model,
    modelKey,
    effort: effort.effort,
    effortRaw: effort.effortRaw,
    source,
    notes,
  };
}

function envIdentity(): { identity: AiIdentity; hasModel: boolean; hasEffort: boolean } {
  const env = process.env;
  // 第三方宿主不写渠道适配器也能接入：CODEMAP_AI_CHANNEL=pi + CODEMAP_AI_*
  const channel = (env.CODEMAP_AI_CHANNEL ?? '').trim();
  const agent = (env.CODEMAP_AI_AGENT ?? '').trim() || channel;
  const agentKey = channel || (env.CODEMAP_AI_AGENT_KEY ?? '').trim();
  const agentVersion = (env.CODEMAP_AI_AGENT_VERSION ?? '').trim();
  const model = (env.CODEMAP_AI_MODEL ?? '').trim();
  const modelKey = (env.CODEMAP_AI_MODEL_KEY ?? '').trim();
  const effortRaw = (env.CODEMAP_AI_EFFORT_RAW ?? env.CODEMAP_AI_EFFORT ?? '').trim();
  const effort = normalizeEffort(effortRaw);
  return {
    identity: {
      agent: agent || UNKNOWN,
      agentKey,
      agentVersion,
      model: model || displayModelName(modelKey),
      modelKey,
      effort: effort.effort,
      effortRaw: effort.effortRaw,
      source: 'env',
      notes: [],
    },
    // 只报了渠道名也算显式声明（否则零改代码接入时这条身份会被当成「没给」）
    hasModel: Boolean(model || modelKey || channel),
    hasEffort: Boolean(effortRaw),
  };
}

// ─────────────────────── 渠道表：谁在调这个 MCP ───────────────────────
//
// MCP 是第三方，它不该在适配器里判「另一个壳在不在」。每个渠道只声明自己的三件事：
//   match()    正向证据：进程里出现了这个壳**自己的**标记（只回答「是不是我」）
//   fallback() 弱证据：本机装了这个壳（只回答「可能是」，不回答「就是」）
//   collect()  取值：版本 / 模型 / 思考深度（只回答「我这边有什么值」）
// 「这次究竟是谁」只在一处判：resolveChannel()。加第三个壳（pi）= 表里加一行；
// 宿主不想改代码也行：设 CODEMAP_AI_CHANNEL=pi + CODEMAP_AI_*，走显式通道（优先级最高）。

export interface ChannelAdapter {
  /** 渠道稳定 key，写进账本的 ai_agent_key */
  key: string;
  /** 显示名，写进账本的 ai_agent */
  agent: string;
  /** 正向证据：进程环境里真有这个壳的标记 */
  match: () => boolean;
  /** 弱证据：本机装了这个壳。只在没有任何正向命中时用 */
  fallback?: () => boolean;
  /** 取值：拿不到就留「未标注」，不编 */
  collect: (opts: DetectOptions) => AiIdentity | null;
}

/** 有序渠道表：表序＝多个标记同时命中时的取舍顺序 */
export const CHANNELS: ChannelAdapter[] = [
  { key: 'workbuddy', agent: 'WorkBuddy', match: isWorkBuddy, collect: detectWorkbuddy },
  { key: 'doubao-office', agent: '豆包', match: isDoubaoMarked, fallback: doubaoInstalled, collect: detectDoubao },
];

export interface ChannelPick {
  adapter: ChannelAdapter;
  /** marker＝进程里真有这个壳的标记；fallback＝只有「本机装了」这种弱证据 */
  via: 'marker' | 'fallback';
  notes: string[];
  /** 同时命中的其他渠道（两个壳标记都配了）：按表序取第一个，其余列在这里 */
  conflicts: string[];
}

/** 一次判完「是谁在调我」：正向标记按表序取第一个；没有标记才退到弱证据；都没有返回 null */
export function resolveChannel(): ChannelPick | null {
  const marked = CHANNELS.filter((c) => c.match());
  if (marked.length) {
    const head = marked[0]!;
    const notes =
      marked.length > 1
        ? [`${marked.length} 个壳标记同时命中（${marked.map((m) => m.key).join(' / ')}）：按渠道表顺序取 ${head.key}`]
        : [];
    return { adapter: head, via: 'marker', notes, conflicts: marked.slice(1).map((c) => c.key) };
  }
  const weak = CHANNELS.find((c) => c.fallback?.());
  if (weak) {
    return {
      adapter: weak,
      via: 'fallback',
      notes: [`只有弱证据：本机装了「${weak.agent}」，但进程里没有它的标记——可能是它，不是确定`],
      conflicts: [],
    };
  }
  return null;
}

function mergeIdentity(primary: AiIdentity, fallback: AiIdentity | null): AiIdentity {
  if (!fallback) return primary;
  const pick = (a: string, b: string) => (a && a !== UNKNOWN ? a : b);
  return {
    agent: pick(primary.agent, fallback.agent),
    agentKey: pick(primary.agentKey, fallback.agentKey),
    agentVersion: pick(primary.agentVersion, fallback.agentVersion),
    model: pick(primary.model, fallback.model),
    modelKey: pick(primary.modelKey, fallback.modelKey),
    effort: pick(primary.effort, fallback.effort),
    effortRaw: pick(primary.effortRaw, fallback.effortRaw),
    source: primary.source,
    notes: [...primary.notes, ...fallback.notes],
  };
}

/** 主入口：显式 CODEMAP_AI_* 优先；否则问渠道表「谁在调我」，再让那个渠道取值；都没命中就未标注 */
export function detectAiIdentity(opts: DetectOptions = {}): AiIdentity {
  const env = envIdentity();
  const pick = resolveChannel();
  const collected = pick ? pick.adapter.collect(opts) : null;
  // 渠道判据（marker / 弱证据 / 冲突）放进 notes，人看 whoami 就知道这条身份靠什么判出来的
  const detected: AiIdentity | null = collected && pick ? { ...collected, notes: [...pick.notes, ...collected.notes] } : collected;
  if (env.hasModel || env.hasEffort) {
    // 显式报了渠道、渠道表却判到另一个壳：以显式为准，别把另一个壳的版本/模型键混进这条身份
    if (env.identity.agentKey && detected?.agentKey && env.identity.agentKey !== detected.agentKey) {
      return {
        ...env.identity,
        source: 'env',
        notes: [`显式声明渠道 ${env.identity.agentKey}，渠道表判到 ${detected.agentKey}：以显式为准，不取另一个壳的值`],
      };
    }
    const merged = mergeIdentity(env.identity, detected);
    // 环境变量给了模型但没给 agent：用渠道表补上，source 仍标 env
    return { ...merged, source: 'env' };
  }
  if (detected) return detected;
  return {
    ...emptyIdentity(),
    notes: [
      ...(pick ? pick.notes : []),
      `没有 CODEMAP_AI_* 环境变量，渠道表也没命中（已登记：${CHANNELS.map((c) => c.key).join(' / ')}）：无法探测`,
    ],
  };
}

/** 终端渲染：给 logic whoami 用 */
export function renderIdentity(id: AiIdentity): string {
  const lines = [
    `agent   ${id.agent}${id.agentVersion ? `  ${id.agentVersion}` : ''}${id.agentKey ? `  [${id.agentKey}]` : ''}`,
    `model   ${id.model}${id.modelKey ? `  [${id.modelKey}]` : ''}`,
    `effort  ${id.effort}${id.effortRaw ? `  (raw=${id.effortRaw})` : ''}`,
    `source  ${id.source}`,
  ];
  for (const n of id.notes) lines.push(`note    ${n}`);
  return lines.join('\n') + '\n';
}
