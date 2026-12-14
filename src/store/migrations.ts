/**
 * 迁移：v1 → v2（M0 已发布，按纪律只增不改；新库由 schema.sql 直接建全量）
 *
 * v2 内容：scopes / projects 表；elements.project_id；relations 的
 * provenance/status/note/evidence 四列（R16/R18）。
 */

import { randomUUID } from 'node:crypto';
import type { SqliteDatabase } from './sqlite.js';

const nowIso = (): string => new Date().toISOString();

function cols(db: SqliteDatabase, table: string): string[] {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return rows.map((r) => r.name);
}

export function upgrade(db: SqliteDatabase): void {
  const cur = db.prepare('SELECT MAX(version) v FROM schema_versions').get() as { v: number | null };
  const from = cur.v ?? 0;
  if (from >= 16) return;

  if (from < 2) upgradeToV2(db);
  if (from < 3) upgradeToV3(db);
  if (from < 4) upgradeToV4(db);
  if (from < 5) upgradeToV5(db);
  if (from < 6) upgradeToV6(db);
  if (from < 7) upgradeToV7(db);
  if (from < 8) upgradeToV8(db);
  if (from < 9) upgradeToV9(db);
  if (from < 10) upgradeToV10(db);
  if (from < 11) upgradeToV11(db);
  if (from < 12) upgradeToV12(db);
  if (from < 13) upgradeToV13(db);
  if (from < 14) upgradeToV14(db);
  if (from < 15) upgradeToV15(db);
  if (from < 16) upgradeToV16(db);
}

/**
 * v16：故事的「改前 / 改后 / 行范围」（2026-12-14，step23）。
 *
 * 原来故事只有一段 claim 和文件/符号级 touch：同一文件的两条故事分不开（C-95 故事 B 拿到 0 单元），
 * 也没法自检"拆得对不对"。before/after 各一句人话；spans 写 `path#符号` 或 `path:L起-止`——
 * 同一文件的不同行＝不同逻辑；行区间重叠＝分不开，应当合并成一条。
 *
 * 旧账留空：不补、不猜；拆解自检对它们只报"没有行范围，无法自检"。
 */
function upgradeToV16(db: SqliteDatabase): void {
  const c = cols(db, 'change_stories');
  const add = (name: string, ddl: string) => {
    if (!c.includes(name)) db.exec(`ALTER TABLE change_stories ADD COLUMN ${ddl}`);
  };
  add('before', 'before TEXT');
  add('after', 'after TEXT');
  add('spans', 'spans TEXT');
  db.prepare('INSERT INTO schema_versions (version, applied_at, description) VALUES (?, ?, ?)').run(
    16,
    nowIso(),
    'change_stories.before/after/spans（故事双句 + 行范围，供拆解自检）',
  );
}

/**
 * v15：模型身份（2026-12-12，step16）。
 *
 * 只记 ai_model / ai_effort 不够：agent 壳不一样，探测模型与思考深度的代码就不一样；
 * 团队复盘时要能分清「豆包 + DeepSeek V4.1 Flash」还是「Claude Code + 别的模型」。
 * 所以把壳（agent/name/key/version）、模型键、思考深度原值、探测来源拆开存。
 *
 * 旧账留空：不补、不猜；页面显示「未标注」。
 */
function upgradeToV15(db: SqliteDatabase): void {
  const has = cols(db, 'changes');
  const add = (name: string, ddl: string) => {
    if (!has.includes(name)) db.exec(`ALTER TABLE changes ADD COLUMN ${ddl}`);
  };
  add('ai_agent', 'ai_agent TEXT');
  add('ai_agent_key', 'ai_agent_key TEXT');
  add('ai_agent_version', 'ai_agent_version TEXT');
  add('ai_model_key', 'ai_model_key TEXT');
  add('ai_effort_raw', 'ai_effort_raw TEXT');
  add('ai_source', 'ai_source TEXT');

  db.prepare('INSERT INTO schema_versions (version, applied_at, description) VALUES (?, ?, ?)').run(
    15,
    nowIso(),
    '模型身份：changes.ai_agent/ai_agent_key/ai_agent_version/ai_model_key/ai_effort_raw/ai_source',
  );
}

/**
 * v14：账本外发（2026-12-12，step15）。
 *
 * 三件事各有自己的列，别挤在一格里：
 *   - `uid`：跨机去重的稳定身份。本机 C-号是自增的，导入别机账本会撞号；uid 不会。
 *   - `intent_ai`：从用户原话里提炼出的「本次改代码意图」。`quote` 仍逐字保留——
 *     原话是核对用的，提炼版是外发用的；前者不替换、后者不冒充原话。
 *   - `ai_model` / `ai_effort`：这次改动用的模型与思考深度，供团队事后按模型复盘。
 *
 * 旧账也要补 uid：否则每次导出都生成一个新身份，同一张账会被当成两条。
 */
function upgradeToV14(db: SqliteDatabase): void {
  const has = cols(db, 'changes');
  const add = (name: string, ddl: string) => {
    if (!has.includes(name)) db.exec(`ALTER TABLE changes ADD COLUMN ${ddl}`);
  };
  add('uid', 'uid TEXT');
  add('intent_ai', 'intent_ai TEXT');
  add('ai_model', 'ai_model TEXT');
  add('ai_effort', 'ai_effort TEXT');

  // 先补值再建唯一索引：唯一索引一旦建上，NULL 之外的重复就写不进去了
  const olds = db.prepare('SELECT id FROM changes WHERE uid IS NULL').all() as Array<{ id: number }>;
  const upd = db.prepare('UPDATE changes SET uid = ? WHERE id = ?');
  for (const r of olds) upd.run(randomUUID(), r.id);
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_changes_uid ON changes(uid)');

  db.prepare('INSERT INTO schema_versions (version, applied_at, description) VALUES (?, ?, ?)').run(
    14,
    nowIso(),
    '账本外发：changes.uid/intent_ai/ai_model/ai_effort（旧账补 uid）',
  );
}

/**
 * v13：账本按项目分开（changes.project_id）。
 *
 * 逻辑账本原来只服务一个仓，项目身份是隐含的；一旦第二个项目开始记账，
 * C-号、回审、缺口会混在一个列表里。把 project_id 落到行上，读侧才有得筛。
 *
 * 旧账统一回填到 dsh-CodeMap-MCP（这套账本就是在这个仓里长出来的）；
 * 找不到项目就留 null，页面上仍能按「未归户」显示，不硬塞。
 */
function upgradeToV13(db: SqliteDatabase): void {
  const has = cols(db, 'changes');
  if (!has.includes('project_id')) db.exec('ALTER TABLE changes ADD COLUMN project_id INTEGER');
  db.exec('CREATE INDEX IF NOT EXISTS idx_changes_project ON changes(project_id)');
  db.prepare(
    `UPDATE changes SET project_id = (SELECT id FROM projects WHERE name = 'dsh-CodeMap-MCP' LIMIT 1)
      WHERE project_id IS NULL`,
  ).run();
  db.prepare('INSERT INTO schema_versions (version, applied_at, description) VALUES (?, ?, ?)').run(
    13,
    nowIso(),
    '账本按项目分开：changes.project_id（旧账归 dsh-CodeMap-MCP）',
  );
}

/**
 * v12：用户原话（quote / quote_note）。
 *
 * 纸面上的 before/after、故事、断言都是 AI 改写的话；光看它们，人没法判断
 * "这到底是不是我说的那件事"。所以把用户那句需求逐字存下来，再把核对结论
 * （对得上 / 哪句扩展了 / 哪句是排查时顺手发现的）写在一行里。
 *
 * quote 不进 frozen_hash：它是对照物，不是声明；允许补录（页面会显示核对结论，
 * 但不冒充"当时就记过原话"）。
 */
function upgradeToV12(db: SqliteDatabase): void {
  const has = cols(db, 'changes');
  if (!has.includes('quote')) db.exec('ALTER TABLE changes ADD COLUMN quote TEXT');
  if (!has.includes('quote_note')) db.exec('ALTER TABLE changes ADD COLUMN quote_note TEXT');
  db.prepare('INSERT INTO schema_versions (version, applied_at, description) VALUES (?, ?, ?)').run(
    12,
    nowIso(),
    '用户原话：changes.quote/quote_note —— 逐字原话 + 核对结论（不进 frozen_hash）',
  );
}

/**
 * v11：提交时补记（late）。
 *
 * 正常顺序是"先纸面、人点头、再写码"。但现实里 AI 常常写完码才想起建单。
 * 这时纸面仍然可以补——**只要它是照对话里的需求写的，不是照代码倒推的**。
 * 补记要自己承认：`late=1`，页面标"提交时补记"，审计口径不变（声明照样逐条对，
 * 只是"声明早于代码"这条证据没有了）。跟 retro 的区别：late 有声明，retro 没有。
 */
function upgradeToV11(db: SqliteDatabase): void {
  if (!cols(db, 'changes').includes('late')) {
    db.exec('ALTER TABLE changes ADD COLUMN late INTEGER NOT NULL DEFAULT 0');
  }
  db.prepare('INSERT INTO schema_versions (version, applied_at, description) VALUES (?, ?, ?)').run(
    11,
    nowIso(),
    '提交时补记：changes.late —— 纸面晚于代码、照对话补写（有声明）',
  );
}

/**
 * v10：追认单。
 *
 * 事后反查出一段改动没走逻辑 diff，只能补"追认"：实测是真的（git 算的），
 * 声明是补不出来的（事后写的"原来"是照代码倒推）。所以给一行标记，
 * 让账上一眼分清"当时声明过"和"事后追认的"——两者的可信度不一样，不能混在一张表里。
 */
function upgradeToV10(db: SqliteDatabase): void {
  if (!cols(db, 'changes').includes('retro')) {
    db.exec('ALTER TABLE changes ADD COLUMN retro INTEGER NOT NULL DEFAULT 0');
  }
  db.prepare('INSERT INTO schema_versions (version, applied_at, description) VALUES (?, ?, ?)').run(
    10,
    nowIso(),
    '追认单：changes.retro —— 事后补的实测没有声明，单独标一类',
  );
}

/**
 * v9：纸面先行 + 故事拆分。
 *
 * 为什么要两张表而不是一行大 JSON：一次改动可能含 10+ 条独立逻辑，
 * 每条各有自己的「要动/不动/预期」，事后要能逐条核对、逐条说"这条超了"。
 * 冻结（confirmed）之后这两张表的内容不许再改——`frozen_hash` 就是拿它算的，
 * 改了就对不上，页面会报"纸面被改过"。
 */
function upgradeToV9(db: SqliteDatabase): void {
  const addCol = (name: string, ddl: string) => {
    if (!cols(db, 'changes').includes(name)) db.exec(`ALTER TABLE changes ADD COLUMN ${ddl}`);
  };
  addCol('confirmed_at', 'confirmed_at TEXT');
  addCol('frozen_hash', 'frozen_hash TEXT');

  db.exec(`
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
  `);
  db.prepare('INSERT INTO schema_versions (version, applied_at, description) VALUES (?, ?, ?)').run(
    9,
    nowIso(),
    '纸面先行：change_stories 故事拆分 + change_claims 单元级断言 + changes.confirmed_at/frozen_hash',
  );
}

function upgradeToV2(db: SqliteDatabase): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS scopes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT UNIQUE NOT NULL,
      roots TEXT NOT NULL,
      excludes TEXT,
      langs TEXT,
      owner TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS projects (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      scope_id INTEGER REFERENCES scopes(id),
      name TEXT NOT NULL,
      root TEXT NOT NULL,
      kind TEXT,
      read_only INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
  `);

  if (!cols(db, 'elements').includes('project_id')) {
    db.exec('ALTER TABLE elements ADD COLUMN project_id INTEGER REFERENCES projects(id)');
  }

  const relCols = cols(db, 'relations');
  const add = (name: string, ddl: string) => {
    if (!relCols.includes(name)) db.exec(`ALTER TABLE relations ADD COLUMN ${ddl}`);
  };
  add('provenance', "provenance TEXT NOT NULL DEFAULT 'auto'");
  add('status', "status TEXT NOT NULL DEFAULT 'active'");
  add('note', 'note TEXT');
  add('evidence', 'evidence TEXT');

  db.exec('CREATE INDEX IF NOT EXISTS idx_rel_prov ON relations(provenance, status)');
  db.prepare('INSERT INTO schema_versions (version, applied_at, description) VALUES (?, ?, ?)').run(
    2,
    nowIso(),
    'scopes/projects + relations.provenance/status/note/evidence',
  );
}

function upgradeToV3(db: SqliteDatabase): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS element_merges (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      target_eid INTEGER NOT NULL,
      sources TEXT NOT NULL,
      name TEXT,
      type TEXT,
      note TEXT,
      at TEXT NOT NULL,
      by TEXT
    );
  `);
  db.prepare('INSERT INTO schema_versions (version, applied_at, description) VALUES (?, ?, ?)').run(
    3,
    nowIso(),
    'element_merges（R19 合并记录）',
  );
}

function upgradeToV4(db: SqliteDatabase): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);
  db.prepare('INSERT INTO schema_versions (version, applied_at, description) VALUES (?, ?, ?)').run(
    4,
    nowIso(),
    'meta（extractor_version；增量抽取）',
  );
}

/**
 * v5：项目树（2026-10-22 用户定：项目要能"包含/合并"，元素归属必须分离）。
 * `parent_id` 让 A、B 两个独立项目能被 C 包住（C 只是目录节点，不搬元素）；
 * `note` 记人工调整的理由（如"这个插件的代码散在 tools/ 和 dsh-pitfall-radar/ 两处"）。
 */
function upgradeToV5(db: SqliteDatabase): void {
  const pcols = cols(db, 'projects');
  if (!pcols.includes('parent_id')) db.exec('ALTER TABLE projects ADD COLUMN parent_id INTEGER REFERENCES projects(id)');
  if (!pcols.includes('note')) db.exec('ALTER TABLE projects ADD COLUMN note TEXT');
  db.exec('CREATE INDEX IF NOT EXISTS idx_projects_parent ON projects(parent_id)');
  db.prepare('INSERT INTO schema_versions (version, applied_at, description) VALUES (?, ?, ?)').run(
    5,
    nowIso(),
    'projects.parent_id/note（项目树与合并）',
  );
}

/**
 * v6：事件批次（2026-10-22，P3）。一次抽取 / 一次 UI 编辑 / 一次 MCP 写入 = 一条 `batch.end` 摘要，
 * change_feed 只读摘要，不再把 30 行字段 diff 摊给 AI。旧事件留 `batch_id=NULL`（来源不明，不冒充批次）。
 */
function upgradeToV6(db: SqliteDatabase): void {
  const ecols = cols(db, 'events');
  if (!ecols.includes('batch_id')) db.exec('ALTER TABLE events ADD COLUMN batch_id TEXT');
  if (!ecols.includes('source')) db.exec('ALTER TABLE events ADD COLUMN source TEXT');
  db.exec('CREATE INDEX IF NOT EXISTS idx_events_batch ON events(batch_id)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_events_type ON events(type, seq)');
  db.prepare('INSERT INTO schema_versions (version, applied_at, description) VALUES (?, ?, ?)').run(
    6,
    nowIso(),
    'events.batch_id/source（批次化变更）',
  );
}

/**
 * v7：逻辑变更账本（2026-12-11，见 docs/设计-逻辑变更diff与范围闸.md §5）。
 *
 * 只加列、不搬迁：`changes` 原来只记 intent + elements，接不上 git（实测 commit_sha/diff_stat
 * 57 条全空）。新增的 8 列把「声明要动什么 / 预期变什么 / 越界了哪些」落到同一行；
 * `change_units` 一行一个被改的逻辑单元（step2 的 diff 结果落这里）。
 * 老账保持空值——不补 commit、不假造声明，界面上显示「未声明」。
 */
function upgradeToV7(db: SqliteDatabase): void {
  const ccols = cols(db, 'changes');
  const add = (name: string, ddl: string) => {
    if (!ccols.includes(name)) db.exec(`ALTER TABLE changes ADD COLUMN ${ddl}`);
  };
  add('status', 'status TEXT');
  add('declared_touch', 'declared_touch TEXT');
  add('declared_not_touch', 'declared_not_touch TEXT');
  add('plan_before', 'plan_before TEXT');
  add('plan_after', 'plan_after TEXT');
  add('base_commit', 'base_commit TEXT');
  add('out_of_scope', 'out_of_scope TEXT');
  add('scope_stat', 'scope_stat TEXT');

  db.exec(`
    CREATE TABLE IF NOT EXISTS change_units (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      change_id     INTEGER NOT NULL,
      eid           INTEGER,
      path          TEXT NOT NULL,
      unit          TEXT,
      kind          TEXT NOT NULL,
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
  `);
  db.prepare('INSERT INTO schema_versions (version, applied_at, description) VALUES (?, ?, ?)').run(
    7,
    nowIso(),
    'changes 声明/实测 8 列 + change_units（逻辑变更 diff 与范围闸）',
  );
}

/**
 * v8：六槽位逻辑表达。
 *
 * 一句"逻辑"必须是**可核对的断言**，不是散文：purpose/input/output/guard/depends/invariant
 * 六格，每格一句。挂在 `body_hash` 上而不是挂在行号上——行号会漂，哈希不会。
 * 这样"hash 变了但六格全同"＝纯重构，"guard 变了"＝行为变了。
 */
function upgradeToV8(db: SqliteDatabase): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS logic_slots (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      eid        INTEGER,
      path       TEXT NOT NULL,
      unit       TEXT,
      body_hash  TEXT NOT NULL,
      slot       TEXT NOT NULL,
      text       TEXT NOT NULL,
      source     TEXT NOT NULL,
      evidence   TEXT,
      at         TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_logic_slots_key ON logic_slots(path, IFNULL(unit, ''), body_hash, slot);
    CREATE INDEX IF NOT EXISTS idx_logic_slots_hash ON logic_slots(body_hash);
  `);
  db.prepare('INSERT INTO schema_versions (version, applied_at, description) VALUES (?, ?, ?)').run(
    8,
    nowIso(),
    'logic_slots 六槽位（purpose/input/output/guard/depends/invariant，挂 body_hash）',
  );
}
