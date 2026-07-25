# M1 验收与回退记录

## 里程碑

- 名称：M1 确定性循环与路由
- 开发分支：`finish/m1-deterministic-loop`
- 上一稳定基线：`finish-m0`，提交 `4b5d8fe727a029a6f666d0a87a3df5b29f7db56d`
- 阶段完成提交：提交后以 `finish-m1^{commit}` 查询
- 稳定标签：`finish-m1`

## 交付范围

M1 包含 Fake Planner、确定性 Orchestrator、确定性 RoleRouter、候选过滤、Tool Registry、`fs.edit`、`shell.test`、Command Verifier、Iteration、Evidence、Checkpoint、Iteration/Turn/墙钟预算控制及 CLI 审计查询。

M1 不包含真实模型、ModelProvider、ReAct Turn、模型语义选择、递归 Dispatch、Agent Instance、任意 Shell、自动代码生成或 Git 自动提交；这些属于 M2 及后续里程碑。

## 功能验收

- 未知项强制路由到 Explorer，明确写任务路由到 Worker，候选产物路由到 Verifier。
- 零候选安全返回 `ASK_USER`、`REPLAN` 或 `BLOCKED`；单候选来源为 `SINGLE_CANDIDATE`，不调用模型；多候选在 M1 返回 `REPLAN`。
- 深度、角色白名单、预算、循环目标、工具权限和资源冲突均有结构化拒绝原因。
- 示例任务可以执行“写文件 → 运行命令验证 → 完成”，并持久化两轮 Iteration、Evidence、Checkpoint 和事件。
- 验证失败时回到下一轮，不进入 `COMPLETED`；达到最大 Iteration 后保存 Checkpoint 并进入 `BLOCKED`。
- 关闭并重开 SQLite 后仍能查询 Task、Iteration、Evidence 和 Event。
- `fs.edit` 拒绝路径穿越、符号链接逃逸和多硬链接目标；拒绝符号链接时不会先在工作区外创建目录。
- `shell.test` 有输出上限、超时、进程组终止和 `SIGKILL` 兜底，并按本地写风险注册。

## 验收命令

在仓库根目录使用 Node.js 22+ 执行：

```bash
npm ci
npm run typecheck
npm run lint
npm test
npm run build
node dist/cli/index.js --help
node dist/cli/index.js tools
```

真实 CLI 冒烟需要在临时 Git 工作区创建 Task，然后执行：

```bash
finish task run <task-id> --write-file result.txt --content done
finish task show <task-id>
finish task iterations <task-id>
finish task evidence <task-id>
finish task events <task-id>
```

2026-07-25 的主工作树门禁结果为：9 个测试文件、35 个测试全部通过，typecheck、lint、build 和真实 CLI 冒烟通过。CLI 冒烟确认 Task 状态为 `COMPLETED`，Iteration 顺序为 `WRITE_FILE`、`VERIFY`，写文件和命令验证 Evidence 均为 `PASSED`，独立 CLI 进程可以读取完整事件。额外测试覆盖最小工具授权、Verifier 执行异常转为 `INCONCLUSIVE`，以及 `WAITING_USER` 不会被 `task run` 自动恢复。

随后在 `.finish/node22-m1-verify` 隔离副本中使用 Node.js `22.23.1` 重新执行 `npm ci`、typecheck、lint、35 个测试、build、CLI 帮助和工具查询，结果全部通过。跨 Node.js 主版本不能复用 `better-sqlite3` 的旧原生二进制，必须重新运行 `npm ci`。

运行时依赖执行 `npm audit --omit=dev` 为 0 个已知漏洞。完整 `npm audit` 仍有 4 个中危开发期传递依赖告警，来源为 `drizzle-kit -> @esbuild-kit -> esbuild`；自动修复会强制安装破坏性旧版 `drizzle-kit@0.18.1`，因此不执行该降级。

## 数据库迁移

M1 正向 migration 为 `migrations/0001_m1_runtime.sql`，新增：

- `iterations`
- `evidence`
- `checkpoints`

回滚 migration 为 `migrations/down/0001_m1_runtime.down.sql`。已在冒烟数据库副本验证：执行回滚后仅删除上述 M1 表，`tasks`、`task_events`、已有 Task 数据和 `0000_initial.sql` migration 记录均保留。

回退前必须备份运行数据库：

```bash
mkdir -p .finish/backups
cp .finish/finish.db ".finish/backups/finish-before-m1-rollback-$(date +%Y%m%d%H%M%S).db"
```

然后对目标数据库执行 down migration：

```bash
node -e "const fs=require('fs');const Database=require('better-sqlite3');const db=new Database('.finish/finish.db');db.exec(fs.readFileSync('migrations/down/0001_m1_runtime.down.sql','utf8'));db.close()"
```

M1 down migration 会删除 Iteration、Evidence 和 Checkpoint 数据，因此必须先备份。Task 和 M0 事件不会被删除。

## 代码回退至 M0

推荐在保留历史的独立分支中执行非破坏性回退，不使用 `git reset --hard`：

```bash
git switch -c rollback/m1 finish-m1
git revert --no-edit finish-m0..finish-m1
git diff --exit-code finish-m0
npm ci
npm run typecheck
npm run lint
npm test
npm run build
```

代码回退和数据库 down migration 是两个独立步骤。只有两者都完成，并重新通过 M0 门禁，才表示完整恢复到 `finish-m0`。

## 恢复 M1

```bash
git switch -c restore/m1 finish-m1
npm ci
npm run typecheck
npm run lint
npm test
npm run build
```

恢复后首次打开数据库会由 migration 执行器重新创建 M1 表，但已通过 down migration 删除的 M1 运行数据只能从备份恢复。
