# M3 验收与回退记录

## 里程碑

- 名称：M3 递归派发与独立验证
- 开发分支：`finish/m3-recursive-dispatch`
- 任务开始基线：提交 `6f02f140d4ba4ac2dc0ee025764b11ed8b348c63`（`finish/interactive-cli` 分支头，工作树干净）
- 阶段完成提交：提交后以 `finish-m3^{commit}` 查询
- 稳定标签：`finish-m3`
- 上一稳定里程碑标签：`finish-m2`

## 交付范围

M3 包含：

- 持久化 Agent Instance：`agent_instances` 表、`CREATED → RUNNING → WAITING_CHILD → RUNNING → WAITING_USER / SUCCEEDED / FAILED / BLOCKED / CANCELLED` 生命周期状态机，非法转换被拒绝并测试覆盖。
- 唯一 Dispatch Service：所有层级共用一个派发入口。每次成功路由签发一次性 `routing_decisions` 凭证（60 秒有效期），派发时校验凭证匹配并原子消费，重放与篡改被拒绝并审计。
- 派发前置校验：Task 活跃状态、父实例活跃、Role 派发权限、最大深度（Task 与父策略取小）、父累计/并发子实例上限、Task 全局并发上限（RUNNING 实例计数）、预算充足、`roleId + objectiveFingerprint` 活动祖先链循环检测、`Role.tools ∩ Task 授权 ∩ 父下放 ∩ 风险策略` 工具交集。
- 越权审计：`dispatch_audits` 表记录每次派发、拒绝与取消；`ROLE_NOT_ALLOWED`、`DEPTH_EXCEEDED`、`CHILD_LIMIT_EXCEEDED`、`TASK_CONCURRENCY_EXCEEDED`、`OBJECTIVE_CYCLE`、`BUDGET_INSUFFICIENT`、`TOOL_NOT_ALLOWED`、`ROUTING_DECISION_REPLAYED` 等拒绝均有审计行。
- 父子预算账本：子预算从父额度预留（受父份额上限约束），消耗立即计入所有祖先与 Task 总账，结算返还未使用部分并削减子预留；账目在内存账本与 `agent_instances` 行双写持久化。
- 取消传播：`cancelTask` 级联取消全部活动后代，`cancelInstance` 只取消自身分支后代；`cancellationRequested` 检查自身、祖先链与 Task 状态；MultiAgentRuntime 在每轮循环、每次 ReAct 运行前检查，`shouldAbort` 钩子在 ReAct 每 Turn 前检查，取消后不再发起模型或工具调用。
- 独立验证与 Completion Contract 门禁：Worker 候选产物强制派发独立 Verifier；`criteria_results` 表持久化每项标准的 `PASSED / FAILED / INCONCLUSIVE`；`command` 类标准由确定性 CommandVerifier 优先裁决，不能被模型评分覆盖；任一必需标准未通过时根 Orchestrator 的 `RETURN_RESULT` 被门禁拒绝并注入失败差异，Task 不得进入 `COMPLETED`。
- 进展指纹与 Recovery 路由：每轮以"标准状态 + 最后子结果摘要"生成指纹，连续三轮相同判定停滞；停滞后根 Orchestrator 以 `mode: "recovery"` 专用提示重跑；Recovery 后仍无新证据则进入 `WAITING_USER`（ASK_USER）而非机械循环。
- CLI：`task agent-run`（多 Agent 递归派发 + 完成契约验收 + Task 状态转换）、`task instances`（实例、标准结果、审计与预算账目查询）。
- M2 在线冒烟补全：`scripts/m2-online-smoke.ts`，使用用户配置的 DeepSeek 密钥（`~/.finish/model-keys.env`）完成真实在线只读工具调用循环。

M3 不含并行子实例执行（同一工作目录写任务默认串行）、崩溃后未完成实例的自动恢复（M4 范围）。

## 功能验收

以下每条对应设计文档第 22 节 M3 验收项，全部有自动化测试证据：

- Worker 遇到未知项时可派发 Explorer，接收结构化结果后继续自身 ReAct 循环：`tests/multi-agent-runtime.test.ts` 验证调用序列 `orchestrator → worker → explorer → worker → verifier → orchestrator`，Worker 在子结果注入后继续运行。
- Worker 不能派发 Worker；Verifier 不能派发任何写角色；所有越权尝试都有审计事件：`tests/dispatch-service.test.ts` 中 Worker→Worker 与 Verifier→Worker 均以 `ROLE_NOT_ALLOWED` 拒绝且 `dispatch_audits` 存在对应 `DISPATCH_REJECTED` 行；Verifier 派只读 Explorer 合法。
- 超过最大深度、子实例数量或 Task 并发上限时拒绝派发：深度 3 超过 `min(taskMaxDepth=2, parentMaxDepth)` 拒绝；父累计子实例 3 达上限拒绝第 4 个；Task 并发上限（RUNNING 计数）达标拒绝并审计。
- 相同 `roleId + objectiveFingerprint` 出现在活动祖先链时拒绝循环委派：Explorer→Explorer 同目标被 `OBJECTIVE_CYCLE` 拒绝。
- 父实例或根 Task 取消后，活动后代不再发起新工具调用：运行中取消测试中 Worker 的 ReAct 从未被调用（runner 仅记录到 Orchestrator 一次），全部实例进入 `CANCELLED`；Service 级测试验证 `cancelTask` 级联与 `cancelInstance` 分支隔离。
- 子预算正确预留、计入祖先总账并返还未使用部分：子预留 20/20/20s，消耗 5/6/4s 后结算，子预留削减为实耗，父与 Task 总账计 5/6/4s，父可用额度回升至 95；三层链路孙消耗 3s 立即计入子与根；份额上限测试验证子预留被父 `budgetShareLimit` 封顶。
- Worker 自称完成但测试失败时，Task 不得完成：完成门禁测试中 Worker RESULT、Verifier RESULT，但 CommandVerifier 返回 `FAILED`（期望退出码 0 实际 1），门禁拒绝 Orchestrator 的 `RETURN_RESULT` 并注入 `COMPLETION_GATE_REJECTED` 差异，最终 Task 保持未完成。
- 所有 Completion Contract 标准通过后才进入 `COMPLETED`：全过场景 outcome.completion.passed=true、criteria 全 `PASSED`；端到端真实模型冒烟中 Task 最终 `COMPLETED`，且 `criteria_results` 记录 `criterion-1 PASSED (COMMAND_VERIFIER)`。
- 连续无进展三轮后进入 Recovery 路由，并最终转入 `WAITING_USER` 或 `BLOCKED`，不得机械循环：停滞测试验证 3 轮相同指纹后发出 `RECOVERY_ENTERED`、Recovery 轮使用 `mode: "recovery"` 提示、Recovery 后仍无新证据时以 ASK_USER 终止且根实例状态为 `WAITING_USER`。
- 每个子 Agent 只能访问 Role、父授权、Task 授权和风险策略交集内的工具：DispatchService 对交集外工具以 `TOOL_NOT_ALLOWED` 拒绝；运行时测试验证 Explorer 无 `fs.edit`、Verifier 无 `fs.edit`、Worker 在写授权后才有 `fs.edit`。

## 在线端到端冒烟

使用用户配置的 DeepSeek 密钥（`~/.finish/model-keys.env`，模型 `deepseek-v4-flash`）：

- M2 补充冒烟（`scripts/m2-online-smoke.ts`）：真实模型完成 `fs.read` 只读工具调用循环并返回结构化 RESULT；2 Turns，用量 1547 tokens，无 STOPPED。
- M3 端到端冒烟（`task agent-run`）：临时工作区任务"创建 done.txt 内容为 finished，验证命令 `grep -q finished done.txt`"。运行产生根 orchestrator 与 worker/verifier（及一次 explorer）实例，Worker 实际写入文件，独立 Verifier 验证候选产物，确定性 CommandVerifier 裁决 `criterion-1 PASSED`，Task 最终 `COMPLETED`；`done.txt` 内容正确；`taskUsage` 从数据库读取为 turns=13 / modelCalls=15 / wallMs≈52s。第二次冒烟中 Verifier 因模型格式问题 BLOCKED，但确定性 command 标准仍独立裁决 PASSED，证明"确定性验证高于模型评分"的门禁顺序。

## 验收命令

```bash
npm ci
npm run typecheck
npm run lint
npm test
npm run build
node dist/cli/index.js --help
node dist/cli/index.js task agent-run --help
```

主工作树门禁结果：22 个测试文件、119 个测试全部通过（其中 M3 新增 36 个：dispatch-service 15、dispatch-propagation 5、dispatch-runtime-acceptance 4、multi-agent-runtime 扩展断言 12 项原有用例增强），typecheck（含 `tsconfig.scripts.json`）、lint、build 全部通过。

在线冒烟命令（需 DeepSeek 密钥）：

```bash
set -a; source ~/.finish/model-keys.env; set +a
npx tsx scripts/m2-online-smoke.ts
```

## 数据与迁移

M3 新增 `migrations/0002_m3_dispatch.sql`：

- `agent_instances`：持久化实例（含预算预留/实耗、结果、生命周期时间戳）。
- `routing_decisions`：一次性派发凭证。
- `dispatch_audits`：派发/拒绝/取消审计。
- `criteria_results`：完成标准评估结果。

回滚迁移：`migrations/down/0002_m3_dispatch.down.sql` 删除上述四张表与索引。

回退前备份（已完成）：

```bash
cp ~/.finish/finish.db ~/.finish/finish.db.backup-m3-<timestamp>
```

升级路径：旧数据库在下次打开时自动应用 0002（`finish_migrations` 表记账），已有 M0-M2 数据不受影响。

## 代码回退

推荐在独立分支使用非破坏性 `git revert` 回退 M3 提交，回到基线 `6f02f14`：

```bash
git switch -c rollback/m3 finish-m3
git revert --no-edit 6f02f14..finish-m3
git diff --exit-code 6f02f14
npm ci && npm run typecheck && npm run lint && npm test && npm run build
```

数据库表回滚（可选，仅在需要清除 M3 运行数据时）：

```bash
sqlite3 <database> < migrations/down/0002_m3_dispatch.down.sql
DELETE FROM finish_migrations WHERE name = '0002_m3_dispatch.sql';
```

或直接从 `~/.finish/finish.db.backup-m3-*` 备份恢复。

恢复至上一稳定里程碑 M2（独立 worktree 验证）：

```bash
git worktree add /tmp/finish-m2-verify finish-m2
cd /tmp/finish-m2-verify && npm ci && npm test
```

## 恢复 M3

```bash
git switch -c restore/m3 finish-m3
npm ci && npm run typecheck && npm run lint && npm test && npm run build
```

恢复代码不会自动恢复已删除的 M3 运行数据；需要时从备份或 `finish_migrations` 重放迁移。
