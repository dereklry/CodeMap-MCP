# CodeMap MCP

把人能接触到的一切（agent、模型、MCP 服务、文档、代码模块、接口、配置……）登记为带全局唯一编号 `E-<n>` 的**元素**：人用 2D 界面查看与修改，AI 通过 MCP 工具查看与写入，两边引用同一个 E 号，同一份 SQLite 库。

> 一句话：给代码库和协作对象建一张"带编号、可追溯、人机共读"的地图，改代码前先看到落点、约束与影响面。

> **对齐私有仓**：`dsh-CodeMap-MCP@0217277`（2026-12-15，step23–25）。每次发版先改这里和 `package.json → privateBase`，再打 tag。

## 特性

- **元素宇宙**：类型可注册；每个元素带固定 E 号、字段、证据、历史与关系边，人工改动不被自动抽取覆盖。
- **代码抽取**：零 wasm、单进程，用 TypeScript API 解析 TS/JS，产出模块/符号/import 边，增量更新（未改动文件跳过）。
- **AI 取数阶梯**：`project_brief` → `project_state` → `element_get` / `element_ego`，返回紧凑文本并带预算尾标；同版本重复取回返回"未变"。
- **约束与事故账本**：真实修过的 bug 记为最高级 L1（带 commit/repro/test）；自动分析只产 L2 建议；改代码前 `preflight` 一次给落点、影响面与核验命令。
- **2D 界面**：零构建单页，模块卡 / 符号 / import 连线，可新建、连线、合并、裁剪，位置按项目持久化。
- **多客户端并发**：标准 stdio MCP，多个客户端各拉一个子进程、共用一个库，写事务加锁重试。
- **幂等写入**：字段值/证据/关系未变不 bump 版本、不记同值历史。

## 本版本开发者自评

当前版本由三块功能组成，成熟度自评如下（如实披露，便于使用者判断预期）：

| 功能 | 自评 | 现状与问题 | 未来方向 |
| --- | --- | --- | --- |
| **代码地图分析** | 70/100，勉强可用 | 对任意代码做元素抽取，生成元素与关联边并画图展示，帮助快速理解代码，也可在开发过程中并行展示 | 界面更好看、增加不同的展示风格 |
| **AI 支撑与代码约束识别** | 40/100 | 辅助 AI 识别代码约束，目标是减少 AI 开发时的意外破坏；当前为申报约束引入了代码注释，多少有一点破坏源码的意味，且 AI 对约束因素的挖掘还不充分 | 提高约束挖掘的充分性，弱化对源码注释的侵入 |
| **代码开发逻辑 diff** | 80/100，好用 | 在 git 之上叠加一层 logic-diff，把「用户原话 → AI 理解转换（团队功能）→ AI 理解的逻辑变化 → 功能模块变化」呈现出来，方便用户检查逻辑实现，并把逻辑过程登记下来，为 AI 能力评估留下线索 | 代码逻辑块的展现形式还可优化；当前逻辑描述由 DeepSeek-v4.1flash 原生第一直觉直出，人读略有不顺，但可凑合看 |

所以，功能一完全是离线分析，不会带来任何破坏。功能二会在代码里侵入注释，且比较难回退，请慎重评估后启动。功能三会在代码 docs 目录下增加 logic 目录存放逻辑变更过程，如需回退把这个 logic 目录删除即可。

## 界面预览

**功能一 · 代码地图分析**：抽取模块 / 符号 / import 关系，在 2D 画布上以元素卡 + 关联边呈现，辅助快速理解代码结构，也可在开发时并行展示。

![功能一：代码地图分析，2D 模块层的元素卡与关联边](assets/screenshots/code-map-2d.png)

**功能三 · 逻辑 diff**：把用户原话、AI 理解转换、逻辑变化与功能模块变化登记进账本，逐条标注「要动 / 不动 / 实测」，方便核对逻辑实现并留下评估线索。变更单里的每条故事写「改前 / 改后」两句与文件行范围，`logic split` 做拆解自检：同一文件的不同行算不同逻辑，行区间重叠就提示合并；拆不开也可以不拆，退回整单「改前 → 改后」。

![功能三：逻辑 diff，logic 账本逐条登记要动与不动](assets/screenshots/logic-diff.png)

## 快速开始

要求 Node ≥ 22.5（使用内置 `node:sqlite`）。

```bash
npm install
npm run build

node dist/cli.js init                  # 建 .codemap/plat.db
node dist/cli.js demo                  # 种 3 个示例元素试手
node dist/cli.js status                # 元素/字段/事件计数
```

### 抽取自己的项目

```bash
# 登记一个扫描范围，再按范围抽取
node dist/cli.js scope add --name my-workspace --root /path/to/workspace
node dist/cli.js extract --scope my-workspace --project my-project=relative/path
node dist/cli.js status
```

### 常用 CLI

```bash
node dist/cli.js get E-2               # 取元素卡
node dist/cli.js search <词>           # 元素/符号搜索（可按约束等级过滤）
node dist/cli.js ego E-6 --hops 1      # 1 跳邻域
node dist/cli.js impact E-304 --depth 2   # 谁依赖它 + 受影响文件/测试
node dist/cli.js preflight "任务词"     # 改前看落点/约束/影响面（单入口）
node dist/cli.js constraints "软删"     # 决策/已知坑检索
node dist/cli.js bugfix list           # L1 事故约束
node dist/cli.js verify --suite all    # 跑测试套件并回写结果
node dist/cli.js ui --open             # 起 2D 界面（127.0.0.1:43130）
```

### 接成 MCP（给 AI 用）

```bash
node dist/cli.js serve --mcp           # stdio MCP 服务
```

在你的 MCP 客户端配置里把命令指向构建后的 `dist/cli.js serve --mcp` 即可；客户端各自拉起子进程，共用本项目的 `.codemap/plat.db`。工具面默认 `core`（只暴露 brief/state/get/search），设环境变量 `CODEMAP_SURFACE=full` 给全量。

## 测试

```bash
npm run smoke          # 服务层冒烟
npm run mcp:smoke      # stdio 真握手：initialize / tools/list / tools/call
npm run http:smoke     # HTTP 只读/写接口
npm run constraint:smoke
npm run bugfix:smoke
npm run infer:smoke
npm run usage:smoke
npm run logic:smoke
npm run eval:smoke
npm run preflight:smoke
```

或 `node dist/cli.js verify --suite all` 一次性跑全部套件。

## 目录结构

```
src/
  code/        # 抽取层：TS/JS 解析、模块/符号/import、范围
  core/        # 领域逻辑：约束、事故、影响、变更账本、对账……
  mcp/         # stdio MCP 工具面与 AI 面渲染
  http/        # 2D 界面的本机只读/写服务
  store/       # SQLite（schema、迁移、连接）
test/          # 冒烟与断言套件（自包含夹具）
web2d/         # 零构建 2D 单页（index / main / logic / eval）
scripts/       # 构建辅助
docs/modules/  # 各层模块说明
```

模块详解见 [docs/modules/](docs/modules/)；协作者（人 / AI）开发约定见 [AGENTS.md](AGENTS.md)。

## 来源与许可

本项目以 MIT License 发布，见 [LICENSE](LICENSE)。原创实现，部分结构参考 MIT 许可项目，详见 [NOTICE.md](NOTICE.md)。
