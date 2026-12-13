# NOTICE — 第三方来源

本项目为原创实现，以下部分**结构参考或改编**自 MIT 许可项目（保留其版权与许可要求）：

| 本项目文件 | 来源 | 许可 | 说明 |
| --- | --- | --- | --- |
| `src/store/sqlite.ts` | [colbymchenry/codegraph](https://github.com/colbymchenry/codegraph) `src/db/sqlite-adapter.ts` | MIT | node:sqlite → better-sqlite3 形状的适配；已删减为最小面 |
| `src/mcp/server.ts`（错误形状与预算思想） | 同上 `src/mcp/tools.ts` | MIT | success-shaped 错误、按规模预算的思想（实现为本项目自写） |
| `web2d/index.html`（**排版布局与视觉样式**） | [Archify](https://github.com/tt-a1i/archify)（skill，MIT；based_on Cocoon-AI/architecture-diagram-generator） | MIT | 参考其等宽圆角卡片、按层/流程分带、连线标签、**正交折线＋遮罩底衬＋细灰线箭头**、点阵画布、左下角图例计数等排版样式；**仅参考样式，未复制其代码、数据或模板** |
| `docs/modules/*.md`（结构） | 同上 `AGENTS.md` | MIT | "架构/坑"书写结构参考 |

仅作设计参考、未搬代码的项目：CodeGraphContext（MIT）、Understand-Anything（MIT）、dsh-codegraph（MIT）。
`dsh-codegraph-mcp` **无 LICENSE**，仅研读配置思路，未搬运任何文件。

npm 依赖：`@modelcontextprotocol/sdk`、`zod`、`typescript`（均为 MIT/Apache-2.0，随包附带各自许可）。
