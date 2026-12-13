# 公开仓发版检查清单

本仓由私有开发仓 `dsh-CodeMap-MCP` 单向转换而来：私有仓日常随便开发，本仓只接收打磨干净的版本。
每次发版按下面过一遍。

## 本次（首版）剔除的私有内容

| 剔除项 | 原因 |
| --- | --- |
| `.codemap/` | 运行时 SQLite、备份、评测记录、dossiers（gitignore 已排除） |
| `.tmp-probe/` | 一次性探测脚本与截图 |
| `dsh/` | 私有接线补丁 `mcp-codemap.patch.yml` |
| `codemap.shell.json` | 私有外壳纳管登记表 |
| `test/bench/` | C6 自评分证据（私有打分与 A/B 结果） |
| `scripts/` 其余全部 | seed-* 播种、bench/ab/dossier/git-link/eval-temporal 等私有评测与管理脚本；仅保留 `copy-assets.mjs`（构建必需） |
| 根目录 `代码设计说明.md` / `代码设计说明v2.md` / `实现导航.md` | 私有设计笔记，未搬入 |
| `docs/` 除 `modules/` 外全部 | 开发日志、变更单、重核、纸面 json、截图、评分记录、AB 对比、开发计划 |
| `200`（空文件） | 误建产物 |
| `node_modules/` / `dist/` | 依赖与构建产物（gitignore 已排除） |

## 本次改写的私有痕迹

- `package.json`：去掉 `private: true`，名称中性化，删除指向私有脚本的 npm script。
- `src/cli.ts`：`demo()` 种子改为中性示例；`usage collect` 不再默认读私有会话目录，必须显式 `--sessions`；scope 用法示例改通用。
- `src/core/session-usage.ts`：头部说明中性化，不写私有目录结构。
- `src/mcp/server.ts`、`src/core/elements.ts`、`src/core/projects.ts`、`src/core/brief.ts`、`src/code/extract.ts`：示例名与注释里的私有项目名改为通用。
- `docs/modules/mcp.md`：删除私有接线实况一节，改为通用 stdio 接法。
- `web2d/main.html`：示例目录名中性化。
- `README.md`：重写为公开简介（旧版是开发日志混合体，未搬入）。

## 每次发版步骤

1. 私有仓打磨到稳定点，打 tag。
2. 从 tag 重新转换：对照上表剔除项逐项核对，勿把 `.codemap/`、`.tmp-probe/`、私有脚本、私有文档带进来。
3. 扫一遍本机痕迹：`D:\`、`C:\Users\`、个人项目名、真实 commit hash、邮箱、token/key。
4. `npm install && npm run build`，跑 `npm run smoke` 及各 `*:smoke` 套件全绿。
5. `git add` 前确认 `node_modules/`、`dist/`、`.codemap/` 被 gitignore 挡住。
6. 打 tag 推公开远端；PR 是唯一允许的反向回流通道。

## 待办（首版未决）

- [x] LICENSE：选 MIT 并落盘 `LICENSE`；`NOTICE.md` 已记录第三方参考来源。
- [ ] `test/` 夹具里的示例名（如 `local_bonsai`、`dsh-codegraph-mcp`、示例 commit hash）为自包含虚构输入，如介意可换成中性名，不影响断言逻辑。
- [x] 初始化 git 仓库：首提交 `28d197f`，已打 annotated tag `v0.1.0`（package.json version 同步 0.1.0）。
- [x] 连接 GitHub 远端 `https://github.com/dereklry/CodeMap-MCP`，已推送 `main` 与 `v0.1.0` 标签。

> 版本锁定：本快照 = tag `v0.1.0`。后续发版从私有仓新 tag 转换后，递增版本号（0.2.0 / 0.3.0…）再打新 tag，不在旧 tag 上移动。
