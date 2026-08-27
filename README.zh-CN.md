# 完成一件事情

[English](README.md) | 简体中文（当前文件）

`finish-one-thing` 是一个面向长任务的本地 Agent CLI。它以 Completion Contract 定义完成标准，通过显式状态机、角色权限、证据、预算和检查点控制循环执行。

当前实现阶段：M4 暂停与恢复。已包含 M1 的确定性循环、M2 的统一多模型 ReAct Runtime（OpenAI Responses、Anthropic Messages、Google Gen AI、OpenAI-compatible、能力策略、权限 Hook、Artifact 压缩）、M3 的持久化 Agent Instance 与唯一 Dispatch Service（一次性派发凭证、越权/深度/并发/预算/循环目标校验与审计、父子预算预留与返还、取消传播、独立 Verifier 与 Completion Contract 完成门禁、进展指纹与 Recovery 路由），以及 M4 的持久化 Checkpoint、Run 会话与崩溃检测、崩溃后自动恢复、用户请求队列、高风险副作用幂等账本与 pause/cancel/resume CLI。M5（CLI 产品化）为下一阶段。

## 快速开始

首次在本仓库构建并链接命令：

```bash
npm ci
npm run build
npm link
```

把模型配置统一放在用户目录，文件权限必须为 `600`：

```bash
mkdir -p ~/.finish
chmod 700 ~/.finish
nano ~/.finish/model-keys.env
chmod 600 ~/.finish/model-keys.env
```

DeepSeek 示例：

```bash
DEEPSEEK_API_KEY='你的密钥'
FINISH_OPENAI_COMPATIBLE_MODEL='deepseek-v4-flash'
```

在任意目录执行即可进入界面：

```bash
finish
```

任意普通目录均为可读写模式，不要求初始化 Git；非 Git 目录会自动跳过 `git.status`、`git.diff` 等 Git 专用能力，不影响其他读写和检查。Orchestrator 只有在实际准备派发写入任务时才会询问授权。Explorer 可通过受控的 `web.search` 检索公开网页，再通过 `web.fetch` 读取官方或权威来源的正文；涉及最新资料或外部事实的任务不再遍历本地目录寻找答案，也不再只依赖搜索摘要。交互命令包括 `/model`、`/status`、`/history`、`/clear`、`/help` 和 `/exit`。也可以用 `finish chat /path/to/project` 显式指定工作目录。

每个用户请求会创建一个可审计 Task，数据默认保存到工作区的 `.finish/finish.db`。交互会话保留最近上下文；写入类子任务会经派发授权后由 Worker 实例执行。

## 环境

- Node.js 20.19 或更高版本；Node.js 22 是主要验收版本
- npm
- Git（可选，仅 `git.status`、`git.diff` 等 Git 专用工具需要）

```bash
npm ci
npm run typecheck
npm run lint
npm test
npm run build
```

`better-sqlite3` 是原生模块。切换 Node.js 主版本后必须重新运行 `npm ci`，不能复用旧 `node_modules`。

## 模型配置

交互模式启动时自动读取 `~/.finish/model-keys.env`，并拒绝权限比 `600` 更宽的文件。已存在的进程环境变量优先，不会被文件覆盖。Provider 不把密钥写入模型上下文、SQLite 或日志：

```bash
export OPENAI_API_KEY=...
export ANTHROPIC_API_KEY=...
export GEMINI_API_KEY=...
```

OpenAI-compatible 默认使用 DeepSeek：

```bash
export DEEPSEEK_API_KEY=...
export FINISH_OPENAI_COMPATIBLE_BASE_URL=https://api.deepseek.com
export FINISH_OPENAI_COMPATIBLE_API_KEY_ENV=DEEPSEEK_API_KEY
export FINISH_OPENAI_COMPATIBLE_MODEL=deepseek-v4-flash
```

通义千问等兼容服务可通过相同三个 `FINISH_OPENAI_COMPATIBLE_*` 变量切换。未通过契约测试的兼容服务不能标记为已验证支持。

离线查询本地能力画像，不会发起 API 请求：

```bash
node dist/cli/index.js providers
node dist/cli/index.js providers --provider openai --model gpt-5-mini
```

## ReAct 运行

先创建 Task，再明确指定 Provider、模型、Role 和本次实例的最小工具授权：

```bash
node dist/cli/index.js react run <task-id> \
  --provider anthropic \
  --model claude-sonnet-4-6 \
  --role explorer \
  --allow-tool fs.list fs.read fs.search web.search web.fetch git.status git.diff
```

Worker 的本地写工具还需要显式 `--allow-write`：

```bash
node dist/cli/index.js react run <task-id> \
  --provider openai \
  --model gpt-5-mini \
  --role worker \
  --allow-tool fs.read fs.search fs.edit shell.run git.status git.diff \
  --allow-write
```

命令逐行输出统一 `AgentEvent`。`shell.run` 不接受 Shell 字符串，只允许 `npm test` 或 `test:*`、`lint`、`typecheck`、`check:*` 脚本；部署、发布、安装、任意 Node 脚本和网络命令会被拒绝。`shell.test` 仅供确定性 Completion Contract Verifier 使用，模型不可调用。

`shell.run` 与 `shell.test` 当前只在 macOS 上启用：它们通过 `sandbox-exec` 拒绝网络访问和工作区、系统临时目录之外的文件写入，并过滤凭证及代理环境变量。其他平台尚无等价隔离后端，因此会安全拒绝执行，而不是降级为不受隔离的子进程。

## 多 Agent 递归派发

M3 的 `task agent-run` 执行完整多 Agent 流程：根 Orchestrator 按需派发 Explorer/Worker/Verifier 子实例，Worker 候选产物强制经过独立 Verifier，`command` 类完成标准由确定性 Verifier 裁决；所有必需标准通过后 Task 才进入 `COMPLETED`：

```bash
TASK_ID=$(node dist/cli/index.js task create \
  --title "创建 done.txt" \
  --objective "在工作目录创建 done.txt 文件，内容为 finished" \
  --verify-command 'grep -q finished done.txt' \
  | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).id))')

node dist/cli/index.js task agent-run "$TASK_ID" \
  --provider openai-compatible \
  --model deepseek-v4-flash \
  --allow-write
```

查询持久化实例、标准结果、审计与预算账目：

```bash
node dist/cli/index.js task instances "$TASK_ID"
```

安全与预算规则：每次派发消耗一次性 `routing_decisions` 凭证；Worker 不能派发 Worker、Verifier 不能派发写角色，越权尝试写入 `dispatch_audits`；深度、子实例数、Task 并发与循环委派受策略限制；子预算从父额度预留并在结算时返还；根 Task 或父实例取消后活动后代不再发起模型或工具调用；连续三轮无进展进入 Recovery 模式，恢复无效时转入 `WAITING_USER` 而非机械循环。

## 暂停与恢复

M4 支持真实长任务生命周期：等待用户、主动暂停甚至进程崩溃后都能从 Checkpoint 恢复，已确认的高风险副作用不会重复执行。

```bash
# 暂停运行中的任务（运行进程在下一轮安全停止并保存 Checkpoint）
node dist/cli/index.js task pause "$TASK_ID"

# 取消任务（级联取消全部活动实例，不再执行新的模型或工具调用）
node dist/cli/index.js task cancel "$TASK_ID"

# 查看用户请求队列、Run 会话与副作用账本
node dist/cli/index.js task requests "$TASK_ID"

# 回答等待用户的问题
node dist/cli/index.js task answer "$TASK_ID" --answer "用方案 A"

# 从 Checkpoint 恢复（等待用户/暂停/崩溃后），可顺带回答 OPEN 请求
node dist/cli/index.js task resume "$TASK_ID" \
  --provider openai-compatible \
  --model deepseek-v4-flash \
  --allow-write
```

恢复语义：

- 等待用户时退出进程，重启后 `task resume` 继续运行；用户回答以 `USER_ANSWER` 消息注入根实例上下文。
- 进程崩溃（`kill -9`、断电）后 `resume` 检测到未关闭的 Run 会话：孤儿子实例结算并标记 `BLOCKED`，根实例从持久化 Checkpoint 恢复继续执行，预算与尝试历史跨进程累计而不重置。
- 高风险副作用（写文件、受控命令）以幂等键记入 `side_effects` 账本；恢复后相同工具与输入的调用会被跳过，不会重复修改文件。
- BLOCKED 根实例代表该次运行已结束并结算，`resume` 会拒绝；用 `task agent-run` 重新运行可获得新的根实例与预算。
- `task agent-run` 检测到未结束的根实例时自动走恢复路径（输出 `resumed: true`）。

## 确定性任务

M1 Fake Planner 仍可离线运行：

```bash
node dist/cli/index.js init .

TASK_ID=$(node dist/cli/index.js task create \
  --title "生成结果文件" \
  --objective "创建 result.txt 并验证内容" \
  --verify-command "node -e \"const fs=require('fs');process.exit(fs.readFileSync('result.txt','utf8')==='done'?0:1)\"" \
  | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).id))')

node dist/cli/index.js task run "$TASK_ID" --write-file result.txt --content done
node dist/cli/index.js task evidence "$TASK_ID"
node dist/cli/index.js task events "$TASK_ID"
```

运行数据默认保存在目标工作目录的 `.finish/finish.db`，Artifact 保存于 `.finish/artifacts/`；若该目录同时是 Git 仓库，这些运行数据不应提交。

## 安全边界

- 全部 Role 共用同一程序化 ReAct 循环，供应商 SDK 只负责模型请求。
- Provider 流必须产生 `DONE`；截断响应、非法 JSON 或第二次格式失败会安全停止。
- 多候选模型选择只能在确定性过滤后的集合中选择，越权 Role、工具、预算会被二次校验拒绝。
- Role 工具上限、实例授权和风险等级在每次工具调用前重新求交集；拒绝产生 `TOOL_REJECTED` 事件。
- 文件工具校验工作区真实路径并拒绝符号链接逃逸；大输出保存为 Artifact，只把头尾采样和引用放入上下文。
- 只有确定性 Verifier 的全部必需标准通过，根 Task 才能进入 `COMPLETED`；模型的局部 `RETURN_RESULT` 不能修改 Task 完成状态。
- MVP 默认不允许任意外网工具、供应商 Agent SDK、自动 Push、发布或部署。
- `web.search` 只访问固定搜索端点并返回公开网页的标题、链接和摘要。
- `web.fetch` 只读访问公开的标准 HTTP/HTTPS URL，拒绝 URL 凭据、本机、私网、链路本地、保留地址、非标准端口及非文本响应，并限制超时、重定向、响应体和输出长度。Shell 仍拒绝网络访问。

## 测试证据

测试包含四家 Provider 流协议契约、DeepSeek/通义兼容契约、三家官方协议适配器共用同一 Runtime 的只读工具循环、Worker 修复预置失败测试、Explorer Artifact、Capability 降级、模型候选越权、格式修复、截断流、工具权限和 Shell allow policy，M3 的 Dispatch 越权与凭证重放、深度/并发/循环目标拒绝、父子预算预留与返还、取消传播、完成门禁与停滞恢复测试，以及 M4 的 Checkpoint 跨进程恢复、副作用幂等去重、崩溃恢复、暂停安全停止与预算账本守恒测试。

已配置 DeepSeek 密钥的环境可运行在线冒烟（真实模型只读工具调用循环）：

```bash
set -a; source ~/.finish/model-keys.env; set +a
npx tsx scripts/m2-online-smoke.ts
```

协议级测试可完全离线复现；在线冒烟属于环境验证。各里程碑验收记录会明确区分这两类证据。

完整设计、里程碑和回退策略见 `LOOP_AGENT_DESIGN.md` 与 `docs/`。
