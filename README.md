# 完成一件事情

`finish-one-thing` 是一个面向长任务的本地 Agent CLI。它以 Completion Contract 定义完成标准，通过显式状态机、角色权限、证据和检查点控制循环执行。

当前实现阶段：M1 确定性循环与路由。已包含 Fake Planner、确定性 RoleRouter、候选过滤、工具注册、Iteration、Evidence、Checkpoint、命令 Verifier 和预算控制。M2 才会接入 OpenAI、Anthropic、Gemini 及 OpenAI-compatible 模型和统一 ReAct Runtime。

## 环境

- Node.js 22 或更高版本
- npm
- Git

```bash
npm ci
npm run typecheck
npm run lint
npm test
npm run build
```

`better-sqlite3` 是原生模块。切换 Node.js 主版本后必须重新运行 `npm ci`，不能复用旧 `node_modules`。

## 确定性任务

下面的 M1 示例不调用 LLM，而是让 Fake Planner 执行用户明确提供的写文件动作，然后按 Completion Contract 运行命令验证：

```bash
npm run build
node dist/cli/index.js init .

TASK_ID=$(node dist/cli/index.js task create \
  --title "生成结果文件" \
  --objective "创建 result.txt 并验证内容" \
  --verify-command "node -e \"const fs=require('fs');process.exit(fs.readFileSync('result.txt','utf8')==='done'?0:1)\"" \
  | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).id))')

node dist/cli/index.js task run "$TASK_ID" \
  --write-file result.txt \
  --content done

node dist/cli/index.js task show "$TASK_ID"
node dist/cli/index.js task iterations "$TASK_ID"
node dist/cli/index.js task evidence "$TASK_ID"
node dist/cli/index.js task events "$TASK_ID"
```

也可以验证一个已经存在的工作区，不提供写入动作：

```bash
node dist/cli/index.js task run <task-id>
```

`finish tools` 可查询 M1 已注册工具，`finish roles` 可查询四个 MVP Role。运行数据默认保存在目标 Git 工作区的 `.finish/finish.db`，该目录不应提交。MVP 不允许在非 Git 目录创建写任务。

## 安全边界

- 只有全部必需标准通过，Task 才会从 `VERIFYING` 进入 `COMPLETED`。
- 验证失败会进入下一轮；达到最大 Iteration、Turn 或墙钟预算后保存 Checkpoint 并停止。
- RoleRouter 会拒绝非法深度、角色白名单、预算、循环目标、工具权限和资源冲突。
- `fs.edit` 只能写工作区内部路径；`shell.test` 只执行用户写入 Completion Contract 的验证命令，并有超时和输出上限。
- M1 不包含真实模型、递归 Dispatch、任意 Shell 或自动生成代码修改。

## 目录

- `src/core/orchestrator`：确定性全局循环
- `src/core/routing`：强制路由、候选过滤和结构化拒绝
- `src/core/verifier`：确定性 Completion Contract 验证
- `src/core/budget`：Iteration、Turn 和墙钟预算
- `src/tools`：工具契约、注册表及 M1 工具
- `src/storage`：SQLite migration、Task 与 Runtime Repository
- `tests`：单元、集成和确定性端到端测试

完整设计、后续里程碑与回退策略见 `LOOP_AGENT_DESIGN.md` 和 `docs/`。
