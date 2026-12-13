# 模块说明：web2d（2D 首屏，M3 前段）

## 1. 职责与接口

- `startUiServer(projectRoot, {port=43130, host='127.0.0.1'})` → `{url, close}`（读 GET + 写 POST，写仅本机）。
- 路由：
  - `/` → `web2d/index.html`（单页，零构建、零前端依赖）
  - `/api/overview` → 与 MCP `element_overview` 同一份聚合（`src/core/overview.ts`）
  - `/api/state?project=&since=` → 与 MCP `project_state` 同一份状态摘要（`stateData`）
  - `/api/graph?project=` → 项目元素 + 模块卡数据 + 符号 + imports 边
  - `/api/element?eid=` → 单元素卡（复用 `ElementService.get`）
  - **写（POST，仅 127.0.0.1）**：`/api/create`（建元素，人写＝`human_edit`）、`/api/link`（`svc.link`，默认 manual）、`/api/unlink`（按 id 或 src/dst/kind，**硬删**）、`/api/field`（改字段，带 `expectedVersion` 乐观锁）、`/api/edge`（改连线 label/note）、`/api/curation`（隐藏/淡化）、`/api/merge`（R19 合并：group 建新父 / absorb 打散）、`/api/group`（把已有 A 设为父、`groups` 包住 B）
- CLI：`codemap ui [--port 43130] [--open]`。

## 2. 关键算法

- **项目过滤**：`graphData` 先按 `projects.name` 取 `project_id`，模块/符号只取该项目的；项目元素本身不过滤。
- **模块卡**：一个 `code_module` 一张卡；卡头 E-号可复制；卡内符号按 kind 上色（函数/类/接口/常量）。
- **imports 连线**：渲染后用 `getBoundingClientRect` 取卡片中心，画 SVG 直线 + 箭头；窗口 resize/搜索会重绘。
- **Inspector**：点卡片或符号 → `/api/element` → 显示 E-号、类型、ref、字段（值/状态/origin/证据/版本）、关系（可点跳转）。
- **人话层（2026-10-20 加）**：模块卡主标题优先 `label_zh`，副行显示代码名与 `layer` 徽标，下面一行 `role`；项目页头显示项目级 `role`。这些字段是普通字段（AI 起草 `ai_draft`，人可改），不是新表。
- **模块层视图（同日加）**：默认折叠——只显示 `←n 入` / `n 出 →` 与内部小点（每导出一个 6px 点，kind 上色，≤14＋`+N`）；右上 `＋/－` 展开符号列表；全局"全部展开/收起"；搜索命中自动展开。入/出度在 `graphData` 里由 imports 边算出（`incoming/outgoing`）。
- **测试折叠**：`layer=测试`（或模块名 `test*`）默认不渲染，勾选"显示测试"才出。
- **四态模式机（互斥）**：`view`（点＝信息）／`move`（移动方块，进入先冻结坐标）／`anchor`（移动锚点，才显示线端绿点）／`edit`（编辑）。`setMode(target)` 统一切换，再点当前态回 view；切换时保存上一态、关弹层。
- **编辑态（M6 第一步）**：`#editBar` 提供"＋新建元素"（表单 → `POST /api/create`）与连线（点起点方块→点终点方块→选 kind→`POST /api/link`）；信息框里字段带「改」（textarea → `POST /api/field`，`expectedVersion`＝元素字段最大版本）与"＋加字段"；连线信息框在编辑态给"删除这条线"（`POST /api/unlink`）。人写一律 `human_edit`，不越 D11。
- **合并工具（R19，2026-10-22）**：编辑条有「🔗连线 / ⊕合并(新父) / ◱包住(设父)」三个子工具；「⊕合并(新父)」点选 ≥2 个方块、填父元素名 → `POST /api/merge {mode:'group'}` → 建新父 + `groups` 边；「◱包住(设父)」**不新建**，点「父卡」再点「被包住的卡」→ `POST /api/group {src,dst}` → 直接给已有 A 建 `groups` 边（A 成为 B 的父，B 折叠进 A、仍可展开）。
- **折叠显示（flattened，2026-10-22）**：被 `groups` 包住的子元素**默认不单独渲染**（收进父），其非 groups 边**重指向父**（`ep()` 映射，父子同端则跳过自环）；父卡上有 `▸ 含 N` 徽标，点它 `toggleGroup` 展开/折叠（展开时才画紫色 groups 边与子卡）。`EXPANDED_GROUPS` 存本机 `codemap:expanded:<project>`，**刷新/重开保持上次展开状态**。
- **位置持久化（2026-10-22）**：`savePos` 写成 `{...readPos(), ...POS}` 合并，`freezeLayout` 用 `{...readPos(), ...saved}` 合并——这样**折叠态未渲染的子卡，其上次拖动位置仍从 localStorage 取回**；`resetOnePos` 同时删内存与持久层。修"刷新后展开子卡回默认位"。`?probe=9` 验证写→读往返。
- **单卡恢复位置（2026-10-22）**：卡片信息框「恢复位置」→ `resetOnePos(eid)` 删该卡 POS 存值并 `render()` 回自动位；拖动 move 处理器加了**边界钳制**（不超出 stage），防止拖出图外够不着。
- **`?probe=8` 残影回归自检（只读）**：复现"进移动态 → 冻结态下 `render()` → 显式 `freezeLayout`"（不依赖 rAF 时序），统计 `#free` 里每个 E-号的节点数，>1 即 `duplicates`。旧版"全捞全 append"的 freezeLayout 会在此报非空。代码内 `freezeLayout` 上方另有长注释说明成因与不变量。
- **删除＝硬删（2026-10-21 用户定，不做软删）**：`/api/unlink` 直接 `DELETE`；UI 删除前 `confirm('删除＝后台数据清除，不可撤销；如需恢复要重新连线/重建')`。
- **线编号 `L-n`（2026-10-22）**：`graphData` 给每条 relation 带 `id`；线中点渲染 `L-<id>`（手工线再带短标签）；`EDGE_BY_KEY`/`edgeKey` 以 `L<id>` 为键；点线弹「连线 L-n」信息框，编辑态可改**短标签(label)＋作用描述(note)**（`POST /api/edge`）与删线（按 id）。
- **锚点可跨边（2026-10-22）**：`sideFromPoint(rect,px,py)` 按指针离哪条边最近决定挂到 top/bottom/left/right；`ANCHOR[key+':s'|':d']` 存 `{side,t}`（旧格式纯数字 t 自动回退到自动边）；`elbowPath/anchorOffset` 做边感知正交走线，`curve` 控制点沿出边外扩。
- **线的可见性（2026-10-22）**：`LINEVIS`（按线 id 存本机 `codemap:linevis`）支持 `muted`（低透明）/`hidden`（不画）；连线信息框有「淡化/隐藏/恢复」；顶栏「▨ 隐藏线 N」切换 `SHOW_HIDDEN_LINES`；「重置位置」一并清空。
- **裁剪上 UI（2026-10-22）**：`graphData` 每个节点带 `attention`（`element_curation` key='*'）；卡片信息框有「淡化/隐藏/恢复」（`POST /api/curation`）；`render` 跳过 hidden（除非顶栏「▨ 已隐藏 N」开 `SHOW_HIDDEN`），muted 加 `.muted`（半透+灰度）。
- **拖动无残影（2026-10-22）**：自由层用 `transform: translate()` 定位（非 left/top），避免 GPU 部分重绘留下的旧位置残影。
- **复制指令**：`[E-x] 名字\n意图：…\n约束：…`，直接粘进会话即可让 AI 定位（AI 侧用 `element_get` 复核）。

## 3. 与参考实现的差异

| 参考 | 差异 |
| --- | --- |
| UA `GraphView.tsx`（@xyflow/react 12 + dagre/elkjs） | 首屏不用 React Flow：只有"模块卡 + 符号点 + imports 线"，用 CSS Grid + SVG 更省、零构建；等需要拖拽/折叠/大规模时才换 |
| codegraph `ui-server` | 借"按一屏切 API"（`api/node|map|flow`）；我们是 `overview/graph/element` 三个 |
| 设计档 §11.4 | 原计划 React Flow 先行；实测"零构建单页"能把首屏交付压到一次会话内，React Flow 留到交互复杂化（M3） |

## 4. 坑

- 服务只绑 `127.0.0.1`；**写接口（POST）额外校验 `req.socket.remoteAddress` 是本机**，非本机 403；仍不提供任意文件读取（无路径参数）。
- 页面渲染后才算卡片坐标；搜索/窗口变化必须重绘 SVG，否则线错位。
- **两个写者**：UI（人，`human_edit`）与 MCP（agent，`ai_draft`）是**两个进程两个连接**，都写同一库；SQLite WAL 保证写串行，但**逻辑冲突靠乐观锁**（`element_upsert`/`/api/field` 带 `expectedVersion`＝元素字段最大版本，不符则 `version_conflict`）。抽取（`extract`）仍是唯一批量写者，`protectHuman` 保证不覆盖人改字段。
- 旧构建/旧页面正在跑时改代码不会生效：重启 `codemap ui` 再刷新（HTML 在启动时读入内存）。
