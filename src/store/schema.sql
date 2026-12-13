-- dsh-CodeMap-MCP 平台库（M0）
-- 设计依据：代码设计说明.md §13；原则：eid 只增不复用；字段是唯一事实源，metrics 是显示缓存。

CREATE TABLE IF NOT EXISTS schema_versions (
  version     INTEGER PRIMARY KEY,
  applied_at  TEXT NOT NULL,
  description TEXT
);

-- 键值元数据（v4）：extractor_version 等；版本变了触发全量重抽
CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- 元素类型注册表（可扩展；内置类型由 seed 写入）
CREATE TABLE IF NOT EXISTS element_types (
  type      TEXT PRIMARY KEY,
  label     TEXT NOT NULL,
  icon      TEXT,
  color     TEXT,
  schema    TEXT,                 -- JSON: [{key,label,kind,required,ai_fillable}]
  builtin   INTEGER DEFAULT 1,
  created_at TEXT NOT NULL
);

-- 范围与项目（v2；R16：范围先于抽取）
CREATE TABLE IF NOT EXISTS scopes (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT UNIQUE NOT NULL,
  roots      TEXT NOT NULL,          -- JSON [路径]
  excludes   TEXT,                   -- JSON [glob]
  langs      TEXT,                   -- JSON [语言]
  owner      TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS projects (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  scope_id   INTEGER REFERENCES scopes(id),
  name       TEXT NOT NULL,
  root       TEXT NOT NULL,
  kind       TEXT,                   -- git|dir|clone|merged
  parent_id  INTEGER REFERENCES projects(id),
  note       TEXT,
  read_only  INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

-- 元素
CREATE TABLE IF NOT EXISTS elements (
  eid        INTEGER PRIMARY KEY AUTOINCREMENT,
  ref        TEXT UNIQUE,
  type       TEXT NOT NULL REFERENCES element_types(type),
  project_id INTEGER REFERENCES projects(id),
  name       TEXT NOT NULL,
  summary    TEXT,
  body       TEXT,
  state      TEXT NOT NULL DEFAULT 'draft',   -- draft|active|offline|missing|dead
  source     TEXT NOT NULL DEFAULT 'manual',  -- manual|scan|import|extract|probe
  owner      TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_elements_type ON elements(type, state);
CREATE INDEX IF NOT EXISTS idx_elements_name ON elements(name);

CREATE TABLE IF NOT EXISTS element_aliases (
  eid   INTEGER NOT NULL,
  alias TEXT NOT NULL,
  PRIMARY KEY (eid, alias)
);

CREATE TABLE IF NOT EXISTS element_tombstones (
  eid       INTEGER PRIMARY KEY,
  ref       TEXT,
  reason    TEXT,
  successor TEXT,
  at        TEXT NOT NULL
);

-- 合并记录（v3；R19）。合并＝人的结构裁剪：来源进墓碑并指向目标
CREATE TABLE IF NOT EXISTS element_merges (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  target_eid INTEGER NOT NULL,
  sources    TEXT NOT NULL,   -- JSON [eid]
  name       TEXT,
  type       TEXT,
  note       TEXT,
  at         TEXT NOT NULL,
  by         TEXT
);

-- 字段：每条信息独立流转（R13/R15）
CREATE TABLE IF NOT EXISTS element_fields (
  eid          INTEGER NOT NULL,
  key          TEXT NOT NULL,
  value        TEXT,                          -- JSON
  state        TEXT NOT NULL DEFAULT 'empty', -- empty|ai_draft|human_edit|ai_confirm|aligned|stale
  author       TEXT,
  author_kind  TEXT,                          -- human|agent
  origin       TEXT,                          -- extract|ai|human
  inferred     INTEGER NOT NULL DEFAULT 0,
  evidence     TEXT,                          -- JSON []
  version      INTEGER NOT NULL DEFAULT 0,
  updated_at   TEXT NOT NULL,
  PRIMARY KEY (eid, key)
);
CREATE INDEX IF NOT EXISTS idx_fields_state ON element_fields(state);

CREATE TABLE IF NOT EXISTS field_history (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  eid         INTEGER NOT NULL,
  key         TEXT NOT NULL,
  version     INTEGER NOT NULL,
  before      TEXT,
  after       TEXT,
  state_after TEXT,
  author      TEXT,
  author_kind TEXT,
  at          TEXT NOT NULL,
  note        TEXT
);
CREATE INDEX IF NOT EXISTS idx_history_eid ON field_history(eid, key, version);

-- 关系（v2：auto=AST；manual=人/agent 给的语义关系；dangling=端点失效）
CREATE TABLE IF NOT EXISTS relations (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  src        INTEGER NOT NULL,
  dst        INTEGER NOT NULL,
  kind       TEXT NOT NULL,
  label      TEXT,
  provenance TEXT NOT NULL DEFAULT 'auto',   -- auto|manual|import
  status     TEXT NOT NULL DEFAULT 'active', -- active|pending|dangling
  note       TEXT,
  evidence   TEXT,
  weight     INTEGER NOT NULL DEFAULT 1,
  meta       TEXT,
  created_by TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (src, dst, kind)
);
CREATE INDEX IF NOT EXISTS idx_rel_src ON relations(src, kind);
CREATE INDEX IF NOT EXISTS idx_rel_dst ON relations(dst, kind);
-- 注意：idx_rel_prov 依赖 v2 列，由 migrations.ts 的 upgrade() 建（旧库先加列再建索引）

-- 视角（R9）
CREATE TABLE IF NOT EXISTS views (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT NOT NULL,
  owner      TEXT,
  spec       TEXT NOT NULL,
  is_default INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- 三方交流（R8）
CREATE TABLE IF NOT EXISTS threads (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  eid        INTEGER NOT NULL,
  title      TEXT,
  status     TEXT NOT NULL DEFAULT 'open',  -- open|answered|closed
  needs      TEXT,                          -- agent|human|any
  created_by TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_threads_eid ON threads(eid, status);

CREATE TABLE IF NOT EXISTS messages (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  thread_id   INTEGER NOT NULL,
  author      TEXT,
  author_kind TEXT,
  body        TEXT NOT NULL,
  refs        TEXT,
  at          TEXT NOT NULL,
  read_by     TEXT
);

-- 对齐报告（R13）
CREATE TABLE IF NOT EXISTS alignments (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  eid           INTEGER NOT NULL,
  key           TEXT NOT NULL,
  verdict       TEXT NOT NULL,   -- consistent|unsupported|contradicted|incomplete
  findings      TEXT,
  at            TEXT NOT NULL,
  by            TEXT,
  field_version INTEGER
);

-- 人的裁剪（R15：只影响显示/提示，不影响存在与计算面；'*' = 整个元素）
CREATE TABLE IF NOT EXISTS element_curation (
  eid       INTEGER NOT NULL,
  key       TEXT NOT NULL DEFAULT '*',
  attention TEXT NOT NULL,       -- watch|normal|muted|hidden
  note      TEXT,
  at        TEXT NOT NULL,
  by        TEXT,
  PRIMARY KEY (eid, key)
);

-- 收缩态显示缓存（R14：由字段派生，可重建）
CREATE TABLE IF NOT EXISTS element_metrics (
  eid          INTEGER PRIMARY KEY,
  metrics      TEXT NOT NULL,
  derived_from INTEGER,
  updated_at   TEXT NOT NULL
);

-- 变更批次（三源汇流）
CREATE TABLE IF NOT EXISTS changes (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER,             -- v13：这条账属于哪个项目（旧账回填 dsh-CodeMap-MCP）
  at         TEXT NOT NULL,
  source     TEXT,                -- agent|human|git|merge
  intent     TEXT,
  summary    TEXT,
  client_id  TEXT,
  session_id TEXT,
  turn_id    TEXT,
  commit_sha TEXT,
  diff_stat  TEXT,
  elements   TEXT,
  -- v7（逻辑变更账本）：声明 → 实测。老账这几列为空＝「未声明」，不是「无越界」
  status              TEXT,       -- draft|applied|verified|abandoned
  declared_touch      TEXT,       -- JSON：声明要动的模块/符号
  declared_not_touch  TEXT,       -- JSON：声明不动的（越界判定的主要依据）
  plan_before         TEXT,       -- 预期：原来怎样
  plan_after          TEXT,       -- 预期：改成怎样
  base_commit         TEXT,       -- diff 基准
  out_of_scope        TEXT,       -- JSON：越界单元 eid
  scope_stat          TEXT,       -- JSON：模块数/单元数/±行/越界数
  -- v9（纸面先行）：人点头的时刻 + 声明内容指纹。确认后声明不许改，改了哈希就对不上
  confirmed_at        TEXT,
  frozen_hash         TEXT,
  -- v10（追认）：事后补的实测。没有声明可比，不能当验收，也不许算进"入账"
  retro               INTEGER NOT NULL DEFAULT 0,
  -- v11（提交闸）：代码写完了才补的纸面。仍算声明（照对话写），但要说清"不是改前声明"
  late                INTEGER NOT NULL DEFAULT 0,
  -- v12（原话锚点）：用户那句需求逐字存 ＋ 核对结论。不进 frozen_hash：它是对照物，不是声明
  quote               TEXT,
  quote_note          TEXT,
  -- v14（账本外发）：稳定 uid（跨机去重）＋ AI 提炼的需求 ＋ 本次模型/思考深度
  -- intent_ai 是原话的「只讲改代码」版；quote 仍逐字保留，两者并存
  uid                 TEXT,
  intent_ai           TEXT,
  ai_model            TEXT,
  ai_effort           TEXT,
  -- v15（模型身份）：agent 壳（名/key/版本）＋ 模型键 ＋ 思考深度原值 ＋ 探测来源
  ai_agent            TEXT,
  ai_agent_key        TEXT,
  ai_agent_version    TEXT,
  ai_model_key        TEXT,
  ai_effort_raw       TEXT,
  ai_source           TEXT
);

-- 故事（v9）：一次提交里的 N 条独立逻辑，各自要动/不动/预期
CREATE TABLE IF NOT EXISTS change_stories (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  change_id INTEGER NOT NULL,
  key       TEXT NOT NULL,
  title     TEXT NOT NULL,
  intent    TEXT,
  claim     TEXT,
  touch     TEXT NOT NULL,
  not_touch TEXT,
  at        TEXT NOT NULL,
  UNIQUE (change_id, key)
);
CREATE INDEX IF NOT EXISTS idx_change_stories_change ON change_stories(change_id);

-- 单元级断言（v9）：声明写到 path#符号:槽位，页面「声明」那一列才有东西
CREATE TABLE IF NOT EXISTS change_claims (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  change_id INTEGER NOT NULL,
  story     TEXT,
  path      TEXT NOT NULL,
  unit      TEXT,
  slot      TEXT,
  text      TEXT NOT NULL,
  at        TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_change_claims_change ON change_claims(change_id);

-- 逻辑变更单元（v7）：一行＝一个被改的逻辑单元；step2 的 diff 结果落这里
CREATE TABLE IF NOT EXISTS change_units (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  change_id     INTEGER NOT NULL,
  eid           INTEGER,
  path          TEXT NOT NULL,
  unit          TEXT,
  kind          TEXT NOT NULL,     -- modified|added|deleted|moved|renamed|comment-only|file-level
  before_hash   TEXT,
  after_hash    TEXT,
  lines_added   INTEGER NOT NULL DEFAULT 0,
  lines_removed INTEGER NOT NULL DEFAULT 0,
  out_of_scope  INTEGER NOT NULL DEFAULT 0,
  why           TEXT,
  evidence      TEXT,
  at            TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_change_units_change ON change_units(change_id);

-- 六槽位逻辑表达（v8）：一句逻辑＝一条可核对断言，挂在 body_hash 上（行号会漂，哈希不会）
CREATE TABLE IF NOT EXISTS logic_slots (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  eid        INTEGER,
  path       TEXT NOT NULL,
  unit       TEXT,                 -- 符号名；NULL＝文件级
  body_hash  TEXT NOT NULL,        -- 这份槽位解释的是哪段函数体
  slot       TEXT NOT NULL,        -- purpose|input|output|guard|depends|invariant
  text       TEXT NOT NULL,
  source     TEXT NOT NULL,        -- mech（L0 结构事实）|llm（L1 云端）|human（L2 人手覆盖）
  evidence   TEXT,                 -- 依据：行号/事实名；无依据的句子不许冒充结论
  at         TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_logic_slots_key ON logic_slots(path, IFNULL(unit, ''), body_hash, slot);
CREATE INDEX IF NOT EXISTS idx_logic_slots_hash ON logic_slots(body_hash);

-- 代码定位（M2 用；先建表保持 schema 稳定）
CREATE TABLE IF NOT EXISTS code_locations (
  eid         INTEGER PRIMARY KEY,
  path        TEXT NOT NULL,
  lang        TEXT,
  start_line  INTEGER,
  end_line    INTEGER,
  body_hash   TEXT,
  module_eid  INTEGER,
  indexed_at  TEXT
);

CREATE TABLE IF NOT EXISTS sync_state (
  path       TEXT PRIMARY KEY,
  mtime      INTEGER,
  size       INTEGER,
  sha        TEXT,
  indexed_at TEXT
);

CREATE TABLE IF NOT EXISTS registry (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  kind          TEXT,
  name          TEXT,
  endpoint      TEXT,
  manifest      TEXT,
  tools         TEXT,
  last_probe_at TEXT,
  status        TEXT
);

-- 事件流：SSE 与回放唯一序列（batch_id/source 的索引由 migrations v6 建：新库走 upgrade，老库要先加列）
CREATE TABLE IF NOT EXISTS events (
  seq       INTEGER PRIMARY KEY AUTOINCREMENT,
  at        TEXT NOT NULL,
  type      TEXT NOT NULL,
  payload   TEXT,
  batch_id  TEXT,
  source    TEXT
);
