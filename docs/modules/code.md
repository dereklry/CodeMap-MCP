# 模块说明：code（抽取层，M2）

## 1. 职责与接口

- `extractProject(svc, db, projectName, root, {excludes, maxFiles})` → `{files, modules, symbols, edges, ms, truncated}`。
- 阶段 1：逐文件解析 → `project` / `code_module` / `code_symbol` 元素＋`contains` 边＋`code_locations`。
- 阶段 2：相对 import 解析 → `module --imports--> module`（`provenance=auto`）。
- 模块三栏字段：`interface.exports[]`、`internals.algorithms[]`、`deps.imports[]`、`files[]`；符号字段：`kind/signature/exported/file/line`。
- `scope.ts`：`saveScope` / `listScopes` / `resolveProject`（项目 root 相对 scope 根解析）。

## 2. 关键算法

- **解析器**：`ts.createSourceFile`（TS/JS/TSX）——确定性、零 wasm；不调 LLM。
- **模块划分**：按目录（`src/mcp/a.ts` → 模块 `src/mcp`）；根目录为 `.`。
- **符号**：顶层 function/class/interface/type/enum/const；类方法记为 `Class.method`。
- **证据**：模块接口字段带 `{kind:'file', path, lines}`；符号有 `file/line` 与 `code_locations`。
- **import 解析**：`ImportDeclaration` 与 `require('...')`；相对路径支持 `../a.js → a.ts`（NodeNext 写法）、`/index.ts` 补全。
- **幂等**：用 `ref` 定位（`module:src/mcp`、`symbol:a.ts#alpha`），重复抽取不新增元素；边 `INSERT OR IGNORE`。

## 3. 与参考实现的差异

| 参考 | 差异 |
| --- | --- |
| codegraph `src/extraction/*` | 它用 tree-sitter＋29 grammar＋worker 池；我们先只做 TS/JS，用 TS API，单进程（本仓 17 文件 196ms，用不着 worker） |
| codegraph `unresolved_refs` 两阶段 | 我们阶段 2 只解析相对 import，不做名字匹配/框架合成（M4 再说） |
| CGC `graph_builder.py` | 参照其"文件→符号→边"顺序；不引图库 |

## 4. 坑

- `ts.createSourceFile` 的 `scriptKind` 要显式传（TSX 必须传 `TSX`，否则 JSX 报错）。
- `schema.sql` 的 `code_locations` 在 v1 就有，抽取器直接写；字段 `body_hash` 暂为 NULL（M3 做 stale 检测时补）。
- 测试夹具里的 import 必须写成真实存在的相对路径；`../a.js` 形式由解析器兜底映射到 `a.ts`。
- 抽取只写 `origin=extract` 的 `ai_draft` 字段；人改过（human_edit）的字段在重复抽取时会被覆盖——M3 要加"人改优先"的跳过逻辑。

## 5. 增量与嵌套（M2.5，已实现）

- `sync_state`（绝对路径 → mtime/size/sha）是增量水位；`meta.extractor_version` 变了强制全量，CLI `--force` 也可。
- 判定顺序：嵌套项目跳过 → mtime+size 相同跳过 → sha 相同只更新 mtime → 真变了才解析。
- 删除的文件：符号元素标 `missing`、清 sync_state。
- `protectHuman`：已有字段是 `human_edit/ai_confirm/aligned` 时抽取器跳过（不再覆盖人的版本）。
- 嵌套：`projects` 表里已登记的子目录，父抽取时跳过，只补 `父项目 --contains--> 子项目` 边。
- 边界：部分文件被跳过时，该模块本次不重写 `interface/internals/deps`（`partialModules` 计数提示），避免用局部聚合覆盖全量。
- 实测：18 文件全量 193ms → 增量 12ms（parsed=0/skipped=18）。

## 6. 约束点（P0，2026-10-24）

- `src/code/constraint-scan.ts`：单符号内识别 ORDER（排序）/BOUND（上限截断）/GUARD（前置校验）/VERSION（版本并发）/IDEMPOTENT（幂等写入）/POLICY（注释里的"必须/不得/只有…"）。
- 归属：**最内层符号**（class 与 method 同行时取 range 最小者），避免约束挂到类上。
- 落库：`constraint` 元素，ref＝`项目:constraint:<kind|POLICY-hash>:<file>#<符号>`（**不带行号**，行漂移不产生孤儿）
  ＋ `references`（auto/active）边指向符号；全量跑把消失的标 `missing`（增量跑没资格判消失，与链同规矩）。
- 过滤（首跑实测的三类假点）：interface/type 声明、正则字面量声明、展示用 `.slice(0,1200)` 等。
- 读侧：`element_get` 卡片 `约束(N)` 段；`chains` 在**路径上**标约束门，并在开头给"你这点上的约束"（该点可能不在任何链上）。

### 6.1 P1 增补（2026-10-24）

- 约束字段加 `tests`：抽取时在 `test/` 等测试文件（排除 `fixture`）里找符号名/特征字面量，记 `file:line`（≤2），**不建边**（"引用"≠"验证"）。
- `EXTRACTOR_VERSION=8`（P1 变更后强制一次全量，让 `tests` 补齐）。
- 现行状态核对不在这里：它是**读时**行为（`src/core/constraint-status.ts`），改文件即可反映，不需要重抽。


## 7. 名字解析（TS checker，2026-10-24）

`src/code/ts-resolve.ts`：用 `ts.createProgram` + `getTypeChecker` 把每个 `CallExpression`/`NewExpression` 解析到**声明位置**（文件＋行），再按抽取侧建的 `文件:行 → file#name` 表映射成 `calls` 边。

补的是词法做不到的四类：
- namespace 导入：`import * as m from './x'; m.foo()`（词法只看到 `m`）
- 方法调用：`svc.upsert(...)`、`this.foo()`（词法只认裸标识符）
- 别名导入：`import { foo as bar }`（按声明解析，不按本地名猜）
- 再导出：`export { x } from './y'`（checker 跟 alias）

**性能关键**：`host.resolveModuleNames` 只解析**相对源码导入**，`types: []`——不把 `node_modules` 的 `.d.ts` 编进来（不限的话 300 文件要 2 分钟；限了 39 文件 0.7s）。
**统计**：`ExtractStats.resolvedCalls`（新增边数；解析器异常记 -1，词法边照旧）。
**不猜**：解析不到（第三方包、动态属性）一律不出边。
