# 模块说明：store（存储层，M0）

## 1. 职责与接口

- 打开/迁移平台库：`openDb(projectRoot)` → `.codemap/plat.db`（WAL）；`migrate(db)` 建表＋写 `schema_versions`＋seed 内置类型。
- 事件：`appendEvent(db, type, payload)` → `events` 表（SSE 与回放的唯一序列）。
- 数据面：`elements / element_fields / field_history / element_curation / relations / views / threads / messages / alignments / element_metrics / changes / code_locations / sync_state / registry`。
- 适配层（`src/store/sqlite.ts`）：`prepare/exec/pragma/transaction/close`，把 `node:sqlite` 包成 better-sqlite3 形状。

## 2. 关键算法

- **WAL**：`journal_mode=WAL` + `synchronous=NORMAL`；单文件、零服务。
- **迁移**：`schema_versions` 记版本；M0 只有 v1（全量 DDL 幂等 `IF NOT EXISTS`）。**发布后只增不改**：改列 = 新迁移，不回头改 v1。
- **字段写入**（`ElementService.writeFieldsMerge`）：`INSERT ... ON CONFLICT(eid,key) DO UPDATE`，`version = 旧+1`，同事务写一条 `field_history`（before/after/state_after/author）。
- **乐观锁**：`expected_version` 与 `MAX(version)` 比；不等返回 `version_conflict`（不抛异常）。
- **ref 分配**：缺省 `type:slug(name)`；冲突时追加 `-<eid>`，保证唯一且人类可读。

## 3. 与参考实现的差异

| 参考 | 差异 |
| --- | --- |
| codegraph `src/db/sqlite-adapter.ts` | 结构照搬，砍掉 `iterate()`、WSL 索引错误改写、`inTransaction` 等我们用不到的面；`require('node:sqlite')` 改由 `createRequire` 加载（ESM） |
| codegraph `schema.sql` | 只借 `schema_versions` / `files→sync_state` 的形状；`nodes` 是代码符号专用，我们是通用 `elements` |
| UA `packages/core/src/schema.ts` | 借"入站数据校验/自愈"的思路；M0 尚未引入 zod 校验层（M1 补） |

## 4. 坑

- `node:sqlite` 在 Node 22/24 打 **ExperimentalWarning 到 stderr**；不影响 stdio 协议，但启动参数仍加 `--disable-warning=ExperimentalWarning`。
- **Windows 上库文件被进程持有时删不掉（EBUSY）**：测试收尾必须先等子进程退出再删（`test/mcp-smoke.mjs` 已按此修）。
- 迁移不可逆：本地实验库可删 `.codemap/` 重建，别在已发布库上改历史 DDL。
