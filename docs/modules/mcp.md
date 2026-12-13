# 模块说明：mcp（工具面，M0）

## 1. 职责与接口

- `startMcpServer(projectRoot)`：stdio 传输；`new McpServer({name:'codemap'}, {instructions})`。
- 工具面（默认 `CODEMAP_SURFACE=core` 只暴露 4 个：`project_brief` / `project_state` / `element_get` / `element_search`；设 `full` 才给全量）：
  - 读侧：`element_overview`（L0 地图）、`project_state`（状态摘要＋since）、`element_get`（元素卡，含 `alive`）、`element_ego`（1–2 跳）、`element_search`（含 2-gram 语义腿）、`project_brief`（开工四件套，含 **scope 与项目树**）、`self_check`、`code_map`（任务→file:line，语义补足）、`impact`、`chains`（终点反向可达）、`change_feed`（批次）、`roadmap`、`constraints`、`verify`、`pulse`、`design_vs_code`、`inbox`（未关闭讨论/stale/pending 边）、`view_get`（人在看哪批）；
  - 写侧：`element_upsert`（AI 面固定 `authorKind=agent`，不能写 `aligned`）、`relation_create`（agent 建边默认 `pending`，D18）、`relation_set_status`（确认/撤回）、`change_record`（intent 登记）、`field_confirm`（到 `ai_confirm`，不碰 aligned）、`thread_post`（人机留言）、`curation_set`（授权裁剪；hidden 复推禁令）。
- `src/mcp/instructions.ts`：`initialize` 返回的唯一真源（取数阶梯＋预算规则＋禁忌）。
- `src/mcp/render.ts`：AI 面渲染器（紧凑文本＋`[budget used/limit]` 尾标）。

## 2. 关键算法

- **紧凑渲染**：实测同一元素卡 缩进 JSON 1125 字 → 紧凑文本 423 字（0.38×）。JSON 只留 CLI/调试。
- **会话去重**：`(eid, include)` 为键，记 `updatedAt|maxVersion|字段数`；未变则回 `↩ E-x 未变（vN）`。
- **success-shaped 错误**：可恢复错误一律 `⚠️ 未完成（reason）：hint`，**不设 `isError`**。
- **预算截断**：按字符剪，尾标给用量；超限提示缩小 include 或调 budget。
- **字段入参归一**：裸值或 `{value,evidence,inferred,state}`；状态由服务层按 `authorKind` 决定。
- **D11 硬拦**：agent 传 `state:'aligned'` 直接拒绝并给正确做法。

## 3. 与参考实现的差异

| 参考 | 差异 |
| --- | --- |
| codegraph `src/mcp/tools.ts` | 借 `NotIndexedError→success-shaped`、`getExploreBudget/getExploreOutputBudget` 的两档预算思想；工具数 8→3（平台语义不同，不做通用查询） |
| codegraph `server-instructions.ts` | 借"单一真源＋分节＋何时不用"的写法；内容换成元素/编号/字段状态机 |
| dsh-codegraph `lib/index.js` | 借 `surface: core/full` 的 gating 思想（M0 未实现，工具少先不做） |
| CGC `tool_definitions.py` | 反例：`execute_cypher_query` 把图库方言漏给模型；我们不做 |

## 4. 坑

- **stdout 只允许协议帧**；任何日志走 `stderr`（`process.stderr.write`）。
- SDK 1.32 用 `registerTool(name, {inputSchema: <raw shape>}, cb)`；`inputSchema` 传的是 **zod raw shape**（`{ query: z.string() }`），不是 `z.object()`。
- 工具前缀用 `codemap_`，避免与本机已装的 `codegraph_*` / `mcp__codegraph__*` 混淆。
- 测试要真握手：`test/mcp-smoke.mjs` 拉起子进程，按行解析 JSON-RPC，断言 `initialize.instructions` 里带 `E-`。

## 5. 客户端接线

- 以 stdio 子进程方式接入任意 MCP 客户端：在客户端的 MCP 配置里声明命令（构建后的 `dist/cli.js serve --mcp`），客户端各自拉起一个进程、共用同一个 `.codemap/plat.db`。
- 工具前缀用 `codemap_`，避免与其它已装 MCP 的工具名混淆。
- 改完 `dist` 后让客户端重连子进程即可生效。

