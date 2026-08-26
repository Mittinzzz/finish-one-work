# M4 验收与回退记录

## 里程碑

- 名称：M4 暂停与恢复
- 开发分支：`feature/m4-pause-resume`
- 任务开始基线：提交 `cb42903`（`finish-m3` 标签指向的提交，工作树干净）
- 稳定标签：`finish-m4`
- 上一稳定里程碑标签：`finish-m3`

## 交付范围

M4 支持"真实长任务生命周期"：任务可以在等待用户、暂停、进程崩溃后安全恢复，已确认的高风险副作用不会被重复执行。包含：

- 持久化 ReAct Checkpoint：`react_checkpoints` 表按实例保存消息历史、turn/model/tool 计数；`SqliteReActCheckpointStore` 替换 M2 的内存实现，进程退出后消息历史仍可恢复。
- 多 Agent 运行状态快照：`run_checkpoints` 表按 Task 保存 RunState（预算计数、startedAt、进展指纹历史、停滞轮数、恢复模式、完成门禁拒绝次数、标准评估结果）；每轮循环开头保存，恢复时重建。
- Run 会话与崩溃检测：`run_sessions` 表记录每次 run 的开始/结束；进程异常退出后会话保持 OPEN，`resume` 检测到 OPEN 会话即判定崩溃，标记 `CRASH_RECOVERED` 并审计。
- 崩溃恢复：孤儿子实例（RUNNING/CREATED/WAITING_CHILD，非根）结算并转 `BLOCKED`（CREATED 转 `CANCELLED`），未使用预算返还；根实例从 Checkpoint 恢复继续执行。
- 预算账本恢复：`DispatchService.restoreTask` 用 `BudgetLedger.fromInstances` 从持久化实例行重建账本；只 attach 非终态子实例（终态子实例已结算，重新 attach 会导致父额度被重复扣减），恢复后预留、占用、消耗冒泡与结算语义守恒。
- 用户请求队列：`user_requests` 表记录 OPEN/ANSWERED 请求；ASK_USER 终态时自动落一条请求；`resume` 携带 `userAnswer` 时关闭请求并把回答以 `USER_ANSWER` 消息注入根实例上下文。
- 高风险副作用账本：`side_effects` 表以幂等键（工具名 + 规范化输入的 SHA-256）唯一索引记录 write/external/destructive 级别的成功工具调用；恢复运行时把本实例已执行副作用键注入 ReAct LoopGuard，相同调用被跳过并提示"恢复运行：该副作用已执行"，不会重复修改文件或重复执行命令。
- 暂停语义：`task pause` 把 Task 置 `PAUSED`；运行循环每轮检测 Task 状态（跨进程经数据库感知），发现暂停即安全停止（保存 Checkpoint、实例转 `WAITING_USER`、Run 会话正常关闭）；`task resume` 恢复。
- 取消语义：`task cancel` 级联取消全部活动实例并关闭后续模型/工具调用；取消后的根实例（终态 `CANCELLED`）拒绝 resume。
- BLOCKED 重试语义：BLOCKED 根实例视为"该次运行已结算"，resume 拒绝并引导用 `task agent-run` 重跑（新根实例、新预算）；`rootInstance` 始终指向最新根实例，Task 用量按最新根实例累计。
- CLI：`task pause`、`task cancel`、`task requests`（用户请求/Run 会话/副作用账本查询）、`task answer`、`task resume`；`task agent-run` 检测到非终态根实例时自动走恢复路径（`resumed: true`）。

M4 不含 M5 的事件流 UI、报告与配置文件；Web 工作台仍属 M6 范围。

## 功能验收

以下每条对应设计文档第 22 节 M4 验收项，全部有自动化测试证据：

- 在等待用户时退出进程，重启后可继续：`tests/m4-resume-acceptance.test.ts` 第一段运行到 ASK_USER 后关闭数据库句柄模拟进程退出；第二段新开 harness（新 DispatchService、新 MultiAgentRuntime、新账本）执行 `resume`，携带 `userAnswer` 完成 Task。断言用户请求被回答并关闭（`ANSWERED`）、根实例 `SUCCEEDED`、恢复的消息历史包含第一段决策与注入的 `USER_ANSWER`。
- 中途取消不会再执行新工具：M3 已验证运行中取消后 Worker 的 ReAct 从未被调用；M4 补充持久化后的取消语义——取消后的根实例 resume 被拒绝（`FinishError`），CLI `task cancel` 对终态 Task 报 `INVALID_TASK_STATUS`。
- Run 中断后不会重复已确认的高风险副作用：`tests/m4-side-effect-dedup.test.ts` 用真实 ReActRuntime + 真实 `fs.edit` 工具验证——第一段写入文件并在副作用账本记录；第二段（新进程、新 LoopGuard）模型再次请求完全相同的 `fs.edit` 调用时被跳过（观察记录含"恢复运行…跳过"），文件内容保持第一次写入结果，账本仍只有一条记录，运行以正常 RESULT 结束。
- 恢复后的预算和尝试历史正确：恢复验收测试断言跨进程 turns 单调累计（不重置）；预算守恒测试（`tests/m4-persistence.test.ts`）验证重启后已结算子实例不再占用父额度（若错误 attach 会直接拒绝派发）、活动子实例仍占用、消耗冒泡继续正确。
- 崩溃恢复：模拟 worker 运行中进程死亡（异常退出、无清理）；断言崩溃现场（Run 会话 OPEN、根 `WAITING_CHILD`、worker `RUNNING`），恢复后 worker 结算并转 `BLOCKED`、会话标记 `CRASH_RECOVERED`、`LEDGER_RESTORED` 审计存在、根实例继续执行至成功。
- 暂停安全停止：Task 置 `PAUSED` 后 resume，运行循环第一轮即检测并安全停止（`STOPPED: task paused by user`），根实例转 `WAITING_USER` 可再次恢复。
- 持久化单元：Checkpoint 跨 store 实例恢复；副作用幂等键稳定且重复入账被唯一索引拒绝；用户请求 OPEN→ANSWERED 状态机；Run 会话 OPEN/FINISHED/CRASH_RECOVERED 生命周期。

## 在线端到端冒烟

使用用户配置的 DeepSeek 密钥（`~/.finish/model-keys.env`，模型 `deepseek-v4-flash`），工作区 `/tmp/finish-m4-smoke`：

- 场景一（BLOCKED 重试 + 副作用幂等）：任务"把 goal.txt 改成 exactly M4-DONE"。第一次运行因密钥未注入而 BLOCKED（0 模型调用）；第二次 12 turns 预算耗尽 BLOCKED（worker 已写入文件，副作用账本记录 1 条 fs.edit）；第三次（30 turns）完整走 worker 写入 → 独立 verifier 验证 → 确定性 command 标准裁决 `PASSED`，Task `COMPLETED`。全程 goal.txt 只有一次有效写入，副作用账本仅 1 条 `fs.edit`（不同实例执行相同输入时幂等键命中，不重复入账）。
- 场景二（崩溃恢复）：任务"把 goal2.txt 改成 exactly CRASH-RECOVERED"。运行 20 秒后 `kill -9` 进程：run_sessions 保持 OPEN、orchestrator 停在 RUNNING、worker/verifier 已 SUCCEEDED、goal2.txt 已写入。随后 `task resume`：检测崩溃会话并标记 `CRASH_RECOVERED`、`LEDGER_RESTORED` 审计（"预算账本已从 3 个持久化实例重建"）、根实例从 Checkpoint 恢复继续运行，最终 Task `COMPLETED`（criteria `PASSED`），预算跨进程累计 turns=14 / modelCalls=18（含崩溃前用量，未重置）。
- CLI 接线：`task requests` 正确展示 Run 会话与副作用账本；`task cancel` / `task resume` 对 COMPLETED 任务分别报"不能取消"/"无需恢复"。

## 验收命令

```bash
npm ci
npm run typecheck
npm run lint
npm test
npm run build
node dist/cli/index.js task pause --help
node dist/cli/index.js task resume --help
node dist/cli/index.js task requests --help
```

当前结果：25 个测试文件、129 个测试全部通过（M4 新增 3 个文件 10 个测试）；`eslint`、`tsc --noEmit`、`tsc -p tsconfig.json` 全部通过。

## 回退方法

1. 数据库迁移回滚：`sqlite3 .finish/finish.db < migrations/down/0003_m4_pause_resume.down.sql`，并从 `finish_migrations` 表删除 `0003_m4_pause_resume.sql` 行。回滚会删除 `react_checkpoints`、`user_requests`、`side_effects`、`run_checkpoints`、`run_sessions` 五张 M4 新表；`tasks`、`agent_instances` 等 M3 表不受影响。
2. 数据备份：任务开始前已备份 `.finish/finish.db.m3-backup`（M3 结束时的数据库快照）。
3. 代码回退：`git checkout finish-m3`（标签指向 M3 完成提交 `cb42903`），或 `git revert` M4 提交序列。
4. 回退验证：`finish-m3` 分支下 `npm ci && npm test` 应保持 M3 的 22 文件 119 测试全部通过；`task agent-run` 与 `task instances` 命令行为与 M3 一致（无 pause/resume/requests/answer 命令）。
5. 里程碑验证：独立 worktree 检出 `finish-m3` 后运行测试确认上一稳定里程碑可用。

## 已知限制

- 恢复期间重新派发的新子实例从空白上下文开始（子实例 Checkpoint 不参与恢复，仅根实例恢复）；重复委派防护依赖目标指纹与完成门禁。
- `task pause` 依赖运行中进程下一轮循环检测数据库状态（最长一个 Turn 的延迟），不中断正在执行的单次模型调用或工具命令。
- 副作用去重按"实例"隔离：同一实例内相同输入跳过；不同实例执行相同写操作会真实执行但账本不重复入账（幂等键唯一索引保证审计不膨胀）。
