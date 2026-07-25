# M0 验收与回退记录

## 里程碑

- 名称：M0 架构骨架
- 开发分支：`finish/m0-architecture`
- 任务开始基线：`c85c7c13a4c7f423c09c7382709048673d06d766`
- 阶段完成提交：提交后以 `finish-m0^{commit}` 查询
- 稳定标签：`finish-m0`

## 交付范围

M0 包含 CLI、配置、Pino 日志、SQLite migration、Drizzle Schema、Task Repository、Completion Contract、Task 状态机、Role Definition、四个 MVP Role、Role Registry、RoutingContext、RoleSelection Schema 与二次 Policy 校验。

M0 不包含 Orchestrator 实际循环、确定性路由执行、真实模型调用、工具执行或递归派发；这些属于 M1 及后续里程碑。

## 验收命令

在仓库根目录使用 Node.js 22+ 执行：

```bash
npm ci
npm run typecheck
npm run lint
npm test
npm run build
node dist/cli/index.js --help
node dist/cli/index.js init .
node dist/cli/index.js task create --title "冒烟任务" --objective "验证任务创建" --verify-command "npm test"
node dist/cli/index.js task list
node dist/cli/index.js roles
```

2026-07-25 的默认本机环境为 Node.js `20.20.2`，上述 typecheck、lint、13 个测试、build 和完整 CLI 冒烟均已通过。随后在 `.finish/node22-verify` 隔离副本中使用 Node.js `22.23.1` 重新执行 `npm ci`、typecheck、lint、13 个测试、build 和 CLI 帮助验证，结果全部通过。`package.json` 按设计要求声明 Node.js `>=22`。

直接在 Node.js 22 中复用由 Node.js 20 安装的 `better-sqlite3` 会因原生模块 ABI 不同而失败，因此跨 Node 主版本后必须重新运行 `npm ci`，不能复用旧 `node_modules`。

运行时依赖执行 `npm audit --omit=dev` 为 0 个已知漏洞。完整 `npm audit` 有 4 个中危开发期传递依赖告警，来源为 `drizzle-kit -> @esbuild-kit -> esbuild`；自动修复会强制安装破坏性旧版 `drizzle-kit@0.18.1`，因此 M0 不执行该降级。

## 数据备份

运行数据默认位于 `.finish/finish.db`。回退前若该数据库存在，先创建备份：

```bash
mkdir -p .finish/backups
cp .finish/finish.db ".finish/backups/finish-before-m0-rollback-$(date +%Y%m%d%H%M%S).db"
```

M0 初始 migration 只创建 `finish_migrations`、`tasks` 和 `task_events`。回退至 M0 前的设计基线时，旧代码不会读取这些表；保留数据库备份后可删除或移走 `.finish/finish.db`。

## 回退至任务开始基线

推荐在保留 M0 历史的前提下创建回退分支，不使用 `git reset --hard`：

```bash
git switch -c rollback/m0 finish-m0
git revert --no-edit c85c7c13a4c7f423c09c7382709048673d06d766..finish-m0
git diff --exit-code c85c7c13a4c7f423c09c7382709048673d06d766
```

最后一条命令应退出 0，表示受版本控制的工作区已恢复到任务开始基线。`.finish`、`node_modules` 和 `dist` 均为忽略目录，不参与该比较；需要完全清理时应先备份数据库，再单独移走这些生成目录。

## 恢复 M0

如需从回退分支恢复 M0，可直接切换到稳定标签或从标签创建新分支：

```bash
git switch --detach finish-m0
git switch -c restore/m0 finish-m0
npm ci
npm run typecheck
npm run lint
npm test
npm run build
```

标签只在全部 M0 门禁、基线恢复验证和工作区检查通过后创建。
