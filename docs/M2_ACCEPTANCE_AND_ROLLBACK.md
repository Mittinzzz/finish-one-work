# M2 验收与回退记录

## 里程碑

- 名称：M2 多模型 ReAct Runtime
- 开发分支：`finish/m2-model-react-runtime`
- 上一稳定基线：`finish-m1`，提交 `f945f21adf391756ed3bfcab327228e18ad73798`
- 阶段完成提交：提交后以 `finish-m2^{commit}` 查询
- 稳定标签：`finish-m2`

## 交付范围

M2 包含：

- 供应商无关的消息、工具、能力、流事件、用量、结束原因和错误模型。
- `OpenAIProvider`：OpenAI 官方 SDK 与 Responses API。
- `AnthropicProvider`：Anthropic 官方 SDK 与 Messages API。
- `GeminiProvider`：Google Gen AI 官方 SDK。
- `OpenAICompatibleProvider`：OpenAI SDK Chat Completions 协议，可配置 `baseURL`、密钥环境变量和模型。
- ModelProvider Registry、Capability Policy、ModelInvoker 和可逆工具名编码。
- 所有 Role 共用的单实例 ReAct Runtime、结构化 TurnDecision、一次格式修复、模型调用/Turn/工具预算和 Checkpoint 抽象。
- SemanticRoleRouter：只在两个以上确定性合法候选时调用模型；一次格式修复后执行 Policy 二次校验和只读 Explorer 安全回退。
- 工具权限 Hook：Role 上限、实例授权、风险授权和系统专用工具四层校验。
- 文件读取、列举、搜索、编辑、受限 npm 测试/检查命令、只读版本查询、Git status/diff。
- 大工具输出 Artifact 保存、头尾采样和上下文引用。
- CLI `providers` 与 `react run`。

M2 不包含持久化 Agent Instance、真正递归 Dispatch、父子预算与取消传播、崩溃后实例恢复或独立 Verifier 派发；这些属于 M3/M4。`REQUEST_DELEGATION` 在 M2 只产生 `DELEGATION_REQUESTED` 事件。

## 功能验收

- 同一个 `ReActRuntime` 通过 OpenAI Responses、Anthropic Messages 和 Gemini 官方协议形状分别完成 `fs.read` 只读工具循环，并产生相同 `TOOL_FINISHED` 和 `RESULT` 语义。
- DeepSeek `deepseek-chat` 与通义 `qwen-plus` 通过 OpenAI-compatible 分片工具名、参数、用量和结束原因契约测试。
- Provider 工具名会把 `fs.read` 编码为供应商安全名称并在内部事件中还原；编码碰撞被拒绝。
- Capability Policy 在模型不支持工具时拒绝请求；不支持并行工具和结构化输出时显式降级。
- Explorer 只能执行只读授权工具；Worker 在显式写授权后可以执行 `fs.edit` 和受限 `shell.run`，修复预置失败测试。
- `shell.run` 不使用系统 Shell，只允许 `npm test` 或 `test:*`、`lint`、`typecheck`、`check:*`；部署脚本和直接 Node 执行被拒绝。
- `shell.run` 与 `shell.test` 在 macOS 上通过 `sandbox-exec` 拒绝网络和工作区、系统临时目录之外的写入，并过滤凭证及代理环境变量；自动化探针证明两条执行路径均不能创建工作区外文件。
- 非 macOS 平台当前没有等价隔离后端，因此两种 Shell 工具会安全拒绝执行，不降级为不受隔离的子进程。
- `shell.test` 仅供确定性 Verifier 使用，即使误授予模型也会在模型请求前产生 `TOOL_REJECTED` 并停止。
- 模型越权工具请求产生 `TOOL_REJECTED`，不执行工具；工具 Schema 或执行错误转为 `TOOL_FINISHED ok:false` Observation，允许下一 Turn 重规划。
- 模型输出非法时只允许一次格式修复；修复失败、修复预算不足或流缺少 `DONE` 时安全停止，Checkpoint 记录真实模型调用次数。
- 多候选模型选择不能选择候选外 Role、扩大工具或预算；读任务可回退到本来属于候选的 Explorer，写任务保持重规划。
- 大输出不完整进入模型上下文，而是写入 `.finish/artifacts/<task-id>/`，Checkpoint 只保存截断采样和 Artifact ID。
- M1 “写文件 → 命令验证 → COMPLETED”真实 CLI 路径继续通过。

## 在线模型说明

验收机器未配置 `OPENAI_API_KEY`、`ANTHROPIC_API_KEY`、`GEMINI_API_KEY`、`DEEPSEEK_API_KEY` 或 `DASHSCOPE_API_KEY`。因此未发送在线计费请求，也没有把本地 Fake Provider 测试表述为在线实模验证。

本里程碑的供应商证据来自：

- 安装并编译官方 SDK：`openai@6.49.0`、`@anthropic-ai/sdk@0.115.0`、`@google/genai@2.13.0`。
- 直接针对官方 SDK 类型和事件形状注入协议流。
- 四家适配器的消息、流式文本、工具参数、用量、结束原因和错误映射契约测试。
- 三家官方协议适配器共用同一 Runtime 的只读工具调用冒烟。

具备密钥的环境可按 README 运行 `finish react run` 完成额外在线冒烟。在线冒烟属于环境验证，不改变核心协议和安全门禁。

## 验收命令

```bash
npm ci
npm run typecheck
npm run lint
npm test
npm run build
node dist/cli/index.js --help
node dist/cli/index.js providers
node dist/cli/index.js tools
```

主工作树门禁结果：15 个测试文件、71 个测试全部通过，typecheck、lint、build 和 `git diff --check` 通过。测试包含 `shell.run` 与 `shell.test` 的工作区外写入拒绝探针、四家 Provider 缺密钥本地失败、语义路由 Provider 异常安全回退，以及 ReAct 最终 Checkpoint 与格式修复调用记账。真实 CLI 验证 M1 确定性任务仍为 `COMPLETED`，无模型密钥时输出结构化 `STOPPED`，误授予 `shell.test` 时在发模型请求前输出 `TOOL_REJECTED` 和 `STOPPED`。

另在独立副本使用 Node.js `22.23.1` 全新执行 `npm ci`，随后 typecheck、lint、15 个测试文件/71 个测试和 build 全部通过；没有复用主工作树由 Node.js 20 编译的 `better-sqlite3`。

运行时依赖执行 `npm audit --omit=dev` 为 0 个已知漏洞。完整 `npm audit` 仍有 4 个中危开发期传递依赖告警，来源为 `drizzle-kit -> @esbuild-kit -> esbuild`；自动修复会强制安装破坏性旧版 `drizzle-kit@0.18.1`，因此不执行该降级。

## 数据与迁移

M2 不新增 SQLite 表或 migration。数据库仍使用 M1 的 `0000_initial.sql` 和 `0001_m1_runtime.sql`。

M2 新增的运行数据仅为 `.finish/artifacts/` 文件。代码回退时可保留 Artifact 作为审计证据；若需要删除，必须先备份并只删除确认属于 M2 运行的 Artifact，不能递归清理整个 `.finish`。

建议回退前备份：

```bash
mkdir -p .finish/backups
cp .finish/finish.db ".finish/backups/finish-before-m2-rollback-$(date +%Y%m%d%H%M%S).db"
cp -R .finish/artifacts ".finish/backups/artifacts-before-m2-rollback-$(date +%Y%m%d%H%M%S)" 2>/dev/null || true
```

## 代码回退至 M1

推荐在独立分支中使用非破坏性 `git revert`，不使用 `git reset --hard`：

```bash
git switch -c rollback/m2 finish-m2
git revert --no-edit finish-m1..finish-m2
git diff --exit-code finish-m1
npm ci
npm run typecheck
npm run lint
npm test
npm run build
```

M2 没有 down migration。回退后 `package.json` 和 lockfile 会移除三家模型 SDK，M1 数据库与 Task 数据保持不变。

已在独立临时 worktree 从 M2 提交执行上述 `git revert`：回退提交后的文件树通过 `git diff --exit-code finish-m1`，与 `finish-m1` 完全一致。随后使用 Node.js `22.23.1` 全新 `npm ci`，M1 的 typecheck、lint、9 个测试文件/35 个测试、build 和真实“写文件 → 命令验证 → COMPLETED”CLI 路径全部通过；验证 worktree 和一次性分支已清理。

## 恢复 M2

```bash
git switch -c restore/m2 finish-m2
npm ci
npm run typecheck
npm run lint
npm test
npm run build
```

恢复代码不会自动恢复手动删除的 Artifact；需要时从 `.finish/backups` 复制回来。
