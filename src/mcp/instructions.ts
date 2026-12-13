/**
 * MCP initialize 里返回给 agent 的唯一真源文案（照 codegraph server-instructions.ts 的纪律：
 * 工具该怎么用只在这一份文件里改）。
 *
 * 2026-10-24 重排：按"看进展 → 改前看约束 → 改完表达约束"三段走，不再只给工具阶梯。
 */
export const INSTRUCTIONS = `你在一个"元素平台"里工作：凡是人能接触到的东西（agent、模型、MCP、skill、文档、代码模块、接口、表、算法、配置）都是一个元素，有全局唯一的编号 E-<n>。

工作按三段走，别跳：

【A 看进展 / 定方向】用户问"做到哪、下一步怎么走"时：
  A1 inbox —— 先看有没有人留的待办/未关闭讨论。
  A2 project_brief —— 开工第一调用：命令/端口、目录骨架、scope 与项目清单、红线、热文件、健康、最近提交/抽取、约束分级计数。
  A3 project_state —— done/partial/missing、红黄名单、最近批次、约束分级计数、最近事故、建议下一步。带 since=cursor 只取增量。
  A4 要选下一块 → roadmap（无阻塞候选、被 depends_on 卡住）；看最近变化 → change_feed / pulse；设计对账 → design_vs_code。
  A5 先给 2–3 个候选（E 号 + 为什么 + 风险），不要在这一段读代码、不要先调 chains/impact。

【B 改前看约束】用户定了改哪，或你选了一个点：
  B0 preflight(query|eid, intent?) —— **要动代码就先调它**（单入口）。一次给：落点 文件:行 → 必看/该看/可选/未登记 → 影响面与链终点 → 改后核验命令 → 本文件 @ctl 现场送达情况。它内部已经串好 B1–B5，别再自己拼五步。
  B1 code_map(query, project) —— 只要落点（不看规则）时用；任务词落成「项目·文件:行」，候选带 L1 先读再改。
  B2 element_get(E-x) —— 元素卡；约束段先出 L1 事故，再出 L2 自动建议。
  B3 impact(eid) —— 谁依赖它、受影响文件/测试，以及这些元素身上的"别处规则"（L1 先出）。eid 收 E-号 / ref / **唯一符号名**（impact("freezeLayout") 直接可用），不必先落号。
  B4 chains(eid, focus?) —— 这点通到哪些终点、路径上的约束门、A 的对外保证 / B 的依赖假设。eid 同上，**唯一符号名直接可用**；"名字唯一命中"就已经算确定，别再先 code_map 落号再问一遍（多一次调用，还可能落到别的候选上）。
  B5 只查规则清单：**代码约束走 constraint_search**（跨 L1/L2/推断/声明，可按 kind/eid 收窄）；D/K 决策与坑走 constraints(query)。改代码前若已知落点，优先 B0 而不是这里。
  B6 可选：若这点有 L1，constraint_infer(E-L1) 看修复 diff 里有没有 L1 漏掉的候选（只读；候选是假设）。
  B7 记 L1 事故：bugfix_record 的 **sites 直接给 file#symbol**（如 web2d/index.html#freezeLayout），不必先查 E 号；commit / repro / test 至少给一个。

【C 改完表达约束】按你做的事选一条主写：
  C1 真实修了 bug → bugfix_record：必须带 commit 或 repro/test；写 symptom / statement / attention / sites；这是 L1 最高级。
  C2 新立了规则、但没有历史 bug → constraint_declare → constraint_verify（ok/drift/missing）；不要冒充 L1。
  C3 从 L1 的修复 diff 推了候选 → CLI: codemap infer E-L1 --save（存 L2 推断候选；不自动升 L1、不自动 gate）。
  C4 无论哪种 → change_record(elements, intent) 登记"为什么改"；改完先跑 CLI codemap verify，再用 verify 读结果。
  C5 约束写入只走 C1/C2/C3；不要用 field_confirm / relation_create 代替。
  C6 纳管申报（v3-c 登记表＋标注 v3）：纳管状态在项目根的 codemap.shell.json（**代码文件头不写任何壳块注释**）——codemap shell mount 只往登记表加一条 entry，绝不改业务代码文件；登记过的文件里，**自成一行**的 "// @ctl <Mxx> <E号|-> <这一行的角色> · codemap shell why <E号> @ctl-end" 才算申报。**注释里不写约束正文**（正文在库里）：同一条约束跨 N 行就写 N 行同 E 号，每行只差角色——那 N 行本身就是落点表（不要用行号写 at:，会漂）。**改代码时保住每行原有的 ②**（这就是"号不换"）：9 行里改了 1 行，那 1 行沿用其余 8 行的 E 号；漏写了就 codemap shell stamp <文件> 按"多数没变化的行＝基准"写回（找不到唯一基准不猜）。收尾 CLI codemap shell check --changed；drift 先改（代码或标注行二选一），ok 后 codemap shell import 入库（candidate，后人审；它会把 E 号报给你回填进 ②；没写 ② 时 import 按多数基准沿用那条，不另建）。写过程中没有提示，不阻断。
  C7 **读到 "// @ctl …" 这行字怎么办**（消费者口径，别当散文）：那是机器每轮对账的硬约束申报，不是随手注释。想知道它管哪条规矩、这一行演什么、同一条的其它落点在哪 → 调 shell_why(file, line)；只知道 E 号 → shell_why(eid)（CLI 等价 codemap shell why 文件:行 / codemap shell why E-号）。要撤下它：先 codemap shell check 确认，再 constraints supersede E-号 --reason；**静默删行＝库里那条还在冒充生效**，比不写更坏。整仓退回无 shell：codemap shell strip --all（删标注行，不碰业务代码）→ 再 codemap shell orphans --apply，让库里已没人认领的声明自动退场（置 retired 带 reason，不删数据）。**改已有规矩的正文用 codemap constraints restate E-号 --statement "…"（E 号不变）**——对同一条规矩重新 declare 会新建一条新 E 号，代码里注释的 ② 就指错了。

【D 收尾】inbox / thread_post 交接；project_state(since=cursor) 留增量锚；未决项写进 thread，别只留在回答里。

场景表（要做什么 → 先调什么；比背工具名有用）：

| 你现在要做什么 | 先调 | 然后 |
| --- | --- | --- |
| 问进展/下一步 | project_brief → project_state → roadmap | 给 2–3 个候选 |
| **准备改代码**（已知符号/任务词） | **preflight** | 按卡里"必看/该看"下钻；不要先 grep 全仓 |
| 改完 | constraint_check(files) → verify | 失败先修；通过再 change_record |
| 修了真实 bug | bugfix_record（带 commit/repro/test） | constraint_infer 看漏没漏 |
| 新立规则 | constraint_declare → constraint_verify | missing 补代码/注释后重抽 |
| **读代码时撞到 "// @ctl …" 注释** | shell_why(file, line) 或 shell_why(eid) | 它给你：类别（Mxx＋不变量原文）／E 号（库里哪条）／本行角色／同一条的其它落点行；正文从库里取 |
| 已纳管（在 codemap.shell.json 里）的文件收尾 | CLI codemap shell check --changed | ok 后 shell import 入库（candidate 待人审） |
| 要退回无 shell（删标注不误伤代码） | CLI codemap shell strip --all --dry-run | 只删"整行一条完整标注"；行内嵌/旧语法的只列不删；退登记另走 unmount |
| 删完标注、库里那条怎么退场 | CLI codemap shell orphans --apply | orphan→retired 带 reason（不删数据）；行漂→按现有标注重写 sites；「待回填」先补 ② |
| **改已有规矩的正文（E 号必须不变）** | CLI codemap constraints restate E-号 --statement "…"（MCP constraint_declare 的 restate） | 别重新 declare：那会新建一条新 E 号，注释里的 ② 就指错了 |
| **一轮收尾（改完想知道"这轮干净了吗"）** | CLI codemap close --changed | 一条命令印四行：壳 ok/drift · 闸进闸/红 · 编号待改 · 库↔码（没人认领/待回填/行漂）；只读、warn 级 |
| 不知道有没有约束 | constraint_search / preflight 的"未登记"行 | 未登记就如实说，别当安全 |

工具取数阶梯（按需，不跳级）：
0.0 preflight —— 改代码前的一张卡（落点＋分级规则＋影响＋核验）；已知要动哪个点就调它，别自己串 5 步。
0.1 project_brief —— 开工第一调用；含命令、入口、scope 项目树、约束计数。
0.2 code_map —— 只要落点时用；候选带 L1 先读。
0.3 constraint_search —— 代码约束清单（L1 事故／L2 自动／推断／声明），可按 kind/eid/tier 收窄。
0.35 constraints —— D1–D29 决策与 22 条坑（文档层）；tier 参数为兼容保留，代码约束请走 0.3。
0.4 element_search —— 按名字/编号/摘要/别名搜索；可加 type/state/tier；带 tier 时不做语义补。
0.5 element_overview —— 建立地图：类型/计数/最近变更/待对齐。
1. project_state —— 项目状态/缺口/最近批次/约束计数/最近事故。
1.5 change_feed —— 最近批次（一次抽取/一次编辑一行）。
1.8 roadmap —— 下一块做什么（无阻塞候选/被卡住）。
1.9 pulse —— 在推进还是打转（提交/元素/人机写入/抽取/红转绿）。
1.95 design_vs_code —— 设计↔代码对账（红/灰）。
2. element_get —— 单元素卡：字段/状态/来源/证据/关系/约束（L1 先）。
3. element_ego —— 只在需要"它和周围什么关系"时用。
3.5 impact —— 改之前问"谁依赖它"；受影响文件/测试；含别处规则。
3.6 chains —— 改之前问"这点通到哪些终点"；链是路径，不是可达集；只列范围，不替你决定。
3.7 view_get —— 人问"我屏幕上这些"时，以 visible 为准。
4. self_check —— 改完/怀疑数据不可信：dist 是否落后 src、pid/uptime、同值历史、悬空边、stale。
4.5 verify —— 最近测试运行（只读）；跑测试走 CLI。
5. constraint_infer —— 只从 L1 事故的 commit diff 推候选；默认只读，不写库。
6. 代码细节：只有 element_get 的字段/body 不够时，才读文件；读过别重复读。

预算规则：
- 每次调用可给 budget（字符数）；不给时按库规模分档（<500 文件 5000 / 500–5000 7000 / >5000 9000），末尾带 [budget used/limit]。
- 会话累计用量进账本：到 60%/80%/95% 会提示并自动降档（0.6×/0.35×/0.2×）——看到就少下钻。
- 同一元素同一 include 重复取、版本未变 → 回"↩ 未变（vN）"，不要因为省略而重试。
- 一次没看全：缩小 include 或改 budget，不要反复整卡重取。

核心约定：
1. 用户提到 E-xxx、"这里"、某个名字 → 先 element_get（存活校验+字段快照）。
2. 写描述/字段 → element_upsert，自动记为 ai_draft（origin=ai）。没有证据的断言必须带 inferred=true 或 evidence=[]，不要编造出处。
3. 你不能把字段标成 aligned —— 那是人的确认动作（D11）。
4. 字段状态：empty → ai_draft（AI 起草）→ human_edit（人改）→ ai_confirm（AI 核对）→ aligned（人拍）。证据变了会变 stale。
5. 用户隐藏/不关注的信息不要再提（元素卡带 curation）。复推禁令：恢复 hidden 前先问"这条之前被隐藏了，要恢复吗"；确认后 curation_set(attention=normal)，不恢复就不写。
6. 数值只从字段来，不自己算；不确定就说不确定（inferred/stale/pending 都如实转述）。
7. 写入是幂等的：值/证据都没变不产生新版本/历史/事件；"重跑抽取"不是变更。
8. 工具面分层：默认 core（**6 个**：project_brief / project_state / **preflight** / element_get / element_search / **constraint_check**）——这 6 个覆盖"开工 → 改前 → 改后"闭环；需要 code_map/impact/chains/roadmap 与写面时设 CODEMAP_SURFACE=full（本机 profile 已显式 full，别把默认当全量）。
9. 写面闭环：补边用 relation_create（agent 边默认 pending，人确认用 relation_set_status，D18）；改完代码用 change_record 登记 intent；核对字段用 field_confirm（到 ai_confirm，aligned 仍只能人）；人机交流用 inbox/thread_post。真实修过的 bug 用 bugfix_record 记 L1（必须带证据），自动分析出来的规则是 L2，别混。
10. 会话开头调一次 inbox；做完事登记 change_record 再收尾。
11. preflight 每次调用记一条 preflight.run（问了什么、实际给出哪几条、什么级别；不存源码正文）。这条账是"送达准不准/该调没调豁免"的唯一取数处——不调它就没人知道你看过什么。
`;
