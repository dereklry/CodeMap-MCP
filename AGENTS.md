# AGENTS.md — 给仓库协作者（人 / AI）的指引

本文件给来读、改这个仓库的协作者看。使用本 MCP 的 AI 看到的运行时指引在 `src/mcp/instructions.ts`（MCP initialize 下发），不在本文件。

## 环境

- Node ≥ 22.5（使用内置 `node:sqlite`），TypeScript 5.6。
- 构建：`npm install && npm run build`（`tsc` 编译 + `scripts/copy-assets.mjs` 把 `src/store/schema.sql` 拷进 `dist/store/`；**新 SQL 不拷就不发布**）。

## 测试

- 单套：`npm run <suite>:smoke`（mcp / http / extract / constraint / bugfix / infer / usage / logic / eval / preflight / check / shell / multi / model）。
- 全量：`node dist/cli.js verify --suite all`。
- 新增行为要挂对应冒烟；`test/asserts/` 是约束断言闸（生产绿 + `--selftest` 违例必红双验），改约束形态时同步。
- 测试夹具自包含，不要依赖本机路径、真实仓库或私有数据。

## 目录约定

```
src/code/    抽取层：TS/JS 解析、模块/符号/import 边、范围
src/core/    领域逻辑：约束、事故、影响、变更账本、对账、逻辑 diff
src/mcp/     stdio MCP 工具面 + AI 面紧凑渲染；instructions.ts 是唯一使用流程真源
src/http/    2D 界面的本机只读/写服务（仅绑 127.0.0.1，写接口校验本机）
src/store/   SQLite：schema.sql、migrations.ts（加列/新表走迁移，别手改库）
web2d/       零构建单页（index / main / logic / eval），无打包步骤
test/        冒烟与断言套件
docs/modules/ 各层模块技术说明
```

## 改动约定

- 写入幂等：字段值/证据/关系未变，不 bump 版本、不记同值历史、不落事件。
- E 号是元素身份：改正文用 `constraints restate`，别重新 declare（那会新建 E 号）。
- AI 起草字段标 `ai_draft`，`aligned` 只能由人拍，协作者不要代标。
- 约束分两级：真实修过的 bug 记 L1（带 commit/repro/test），自动分析只产 L2，别混级。
- 新增 MCP 工具先看 `src/mcp/instructions.ts` 的取数阶梯与预算规则，保持 `core` 面精简，重工具放 `full`。
- 不引入运行时外部服务依赖；界面保持零构建。

## 提交前自检

1. `npm run build` 通过（tsc 无报错）。
2. 相关 `*:smoke` 全绿，新行为有断言。
3. 没有把本机绝对路径、私有数据、密钥带进提交。
