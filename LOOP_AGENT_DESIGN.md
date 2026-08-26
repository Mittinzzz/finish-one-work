# “完成一件事情”产品与技术设计文档

> 文档状态：已定版 v1.0  
> 当前定位：后续设计、开发与验收的唯一事实来源（Source of Truth）  
> 最后更新：2026-07-25  
> 目标读者：产品负责人、首次开发 Agent 的工程师、后续参与开发的 AI Agent

---

## 0. 如何使用本文档

本文档不仅描述想法，还用于驱动后续开发。修改时请保留以下状态标记：

- `[已决定]`：后续开发默认直接执行，不再重复确认。
- `[待确认]`：尚未决定，开发到相关阶段前需要确认。
- `[暂缓]`：本阶段明确不实现。
- `[验收]`：必须能通过测试或可观察证据证明。

如果修改某项设计，请同时更新：需求、数据结构、接口、验收条件和里程碑。若它们冲突，优先级依次为：

1. 安全与数据保护约束。
2. 明确标记的验收条件。
3. 产品需求。
4. 技术设计。
5. 示例与说明。

### 0.1 后续执行协议

当用户要求“按照文档开始开发”时，执行 Agent 应遵循：

1. 读取本文档全文及当前代码库，不使用历史记忆替代最新文件。
2. 找到第 22 章当前里程碑，只实施该里程碑范围。
3. 对 `[已决定]` 内容直接执行；对阻塞开发的 `[待确认]` 内容才询问。
4. 不擅自加入文档未要求的大型框架、云服务或复杂基础设施。
5. 开始任务前记录当前分支、基线 Commit SHA 和工作区状态，识别并保护用户已有的未提交修改。
6. 每完成一个独立功能单元，运行相关测试并创建原子 Commit；一次 Loop Iteration 只写 Checkpoint，不要求一次 Git 提交。
7. 每完成一个里程碑，运行该阶段验收，记录证据，并在验收通过后创建里程碑 Commit 和 Tag。
8. 更新第 28 章实施记录、已知问题、基线 Commit SHA、Tag 和下一步。
9. 未通过验收时不得宣布该阶段完成，也不得创建里程碑 Tag。
10. 默认只在本地提交，不自动 Push、合并、发布或创建 PR。
11. 回退默认使用第 12.4 节的非破坏性策略；任何可能丢失用户代码的操作必须先获得确认。
12. 涉及删除数据、发布、远程写操作、凭证、付费资源或破坏性 Git 操作时必须再次获得用户确认。

---

## 1. 背景

产品发起人已有 RAG Agent 开发经验，并了解过 Claude Code 的部分源码或实现资料。这意味着已经熟悉“检索内容后交给模型回答”的基本链路，但本项目需要进一步掌握 Agent Harness。

RAG Agent 的典型链路是：

```text
问题 → 检索 → 拼接上下文 → 模型回答
```

“完成一件事情”的核心链路是：

```text
目标 → 建立完成标准 → 获取上下文 → 采取行动 → 验证结果
     → 未完成则分析原因并继续 → 完成或安全停止
```

两者的关键区别不是模型更聪明，而是“完成一件事情”需要具备：

- 可执行工具，而不只是知识检索。
- 长任务状态，而不只是单轮上下文。
- 基于证据的完成判定，而不只是生成答案。
- 权限、预算、重试、暂停和恢复机制。
- 子 Agent 的上下文隔离与任务派发。
- 对真实世界副作用的安全控制。

RAG 仍然有价值，但在本项目中它属于“上下文工具”或“知识来源”，不是主循环本身。

---

## 2. 产品愿景

### 2.1 一句话定义

“完成一件事情”是一个面向长任务的目标执行工作台：用户描述目标和完成标准后，系统能够规划、调用工具、派发子 Agent、验证结果并持续迭代，直到目标被证据证明完成，或进入明确的人工介入状态。

### 2.2 产品承诺

系统不承诺“任何事情都能完成”，而承诺：

1. 始终知道当前目标、进度、阻塞原因和剩余预算。
2. 不以模型主观判断代替可执行验证。
3. 失败后不会机械重复同一动作。
4. 遇到风险、歧义或权限问题时能够暂停并请求用户。
5. 任务可暂停、恢复、审计和复盘。
6. 最终结论附带证据，而不是只说“已完成”。

### 2.3 非目标

首个版本不追求：

- 通用 AGI 或完全无人监管的电脑控制。
- 任意数量、自由通信的 Agent Swarm。
- 跨多台机器的分布式调度。
- 企业级多租户、计费和复杂 RBAC。
- 自动执行不可逆的生产操作。
- 通过提示词解决所有工作流，忽略程序状态机。

---

## 3. 目标用户与首个场景

### 3.1 目标用户

`[已决定]` 首个用户是产品发起人自己，具备工程背景，可使用终端并理解测试、Git 和日志。

### 3.2 首个任务领域

`[已决定]` MVP 聚焦本地软件工程任务，例如：

- 修复失败测试，直到测试通过。
- 实现一个有明确验收测试的小功能。
- 调研代码库并生成带证据的技术报告。
- 根据规范修改代码并运行 lint、typecheck 和 test。

`[暂缓]` MVP 不直接覆盖发消息、下单、付款、生产发布、数据库写入等高风险办公或业务任务。

### 3.3 典型用户故事

```text
作为开发者，
我希望输入“修复 auth 模块失败测试，不能改公开 API，最多尝试 8 轮”，
系统能够调查失败、修改代码、重复运行测试，
在全部目标测试通过后给出改动和验证证据；
如果无法完成，则保存状态并告诉我阻塞原因，而不是无限循环。
```

---

## 4. 产品形态

### 4.1 总体决策

`[已决定]` 最终产品采用“Codex 式任务工作台 + CLI 执行内核”。

```text
Web/桌面任务工作台
        ↓
FinishOneThing API / Event Stream
        ↓
Task Orchestrator
        ↓
Agent Runtime / CLI
        ↓
文件、Shell、Git、浏览器、MCP、RAG、子 Agent
```

### 4.2 开发顺序

`[已决定]` 先做 CLI 和运行时，再做任务工作台。

原因：

- Agent 的难点在循环、验证、权限和恢复，不在界面。
- CLI 容易观察原始事件、调试工具调用和复现问题。
- 稳定的 Runtime 可供 CLI、Web、IDE 和自动化共同复用。

### 4.3 CLI 草案

```bash
finish init
finish run "修复 auth 模块失败测试" --criteria "相关测试全部通过" --max-iterations 8
finish status
finish inspect <task-id>
finish logs <task-id> --follow
finish pause <task-id>
finish resume <task-id>
finish cancel <task-id>
finish answer <task-id> <request-id> --choice approve
```

### 4.4 工作台页面

MVP 后的工作台至少包括：

- 任务列表：运行中、等待用户、暂停、完成、失败。
- 新建任务：目标、完成标准、限制条件、预算、工作目录。
- 任务详情：计划、当前动作、事件时间线、子 Agent、产物、证据。
- 用户介入卡片：授权、补充信息、选择方案。
- 完成报告：结果、变更、验证证据、成本、风险。

---

## 5. 核心概念

### 5.1 Task

一次用户目标的完整生命周期。Task 可以经历多次 Agent Run，暂停后仍然存在。

### 5.2 Run

Task 的一次连续执行。进程退出、预算耗尽或等待用户时结束；恢复后创建新的 Run。

### 5.3 Iteration

一次业务层循环，通常包含“选择下一步、执行、收集证据、验证”。它不等于一次模型 API 请求。

### 5.4 Turn

模型输出工具调用、工具返回结果、模型继续决策的一次 Agent SDK 内部往返。

### 5.5 Completion Contract

任务开始前建立的完成契约，由目标、成功标准、验证方式、限制条件和预算组成。

### 5.6 Evidence

支持某项成功标准的可复查事实，例如测试退出码、命令输出摘要、文件哈希、截图或结构化检查结果。

### 5.7 Checkpoint

可以恢复任务的持久化状态，包括任务状态、计划、尝试历史、文件变更引用、会话 ID 和预算。

### 5.8 Agent Role

Agent Role 是可复用的角色定义，不是一次运行，也不等于全局 Workflow。它至少包含：稳定提示词、能力标签、工具集合、权限策略、局部完成策略、ReAct 运行参数、路由条件和子 Agent 派发策略。

### 5.9 Agent Instance

Agent Instance 是某个 Role 在特定局部目标、上下文、预算和父子关系下的一次具体运行。每次派发都必须创建新的 Instance，并分配独立的 `instanceId`、局部状态、上下文和预算账本。

### 5.10 Workflow

Workflow 是确定性步骤、状态转换和多个 Agent Role 的组合规则。全局 Task Workflow 决定“何时让谁做什么”；Role 的局部 Workflow 决定该实例如何完成自己的局部目标。同一个 Role 可以被多个 Workflow 复用。

### 5.11 Dispatch

Dispatch 是根据已选 Role 创建并运行 Agent Instance 的机制。Role 选择和 Dispatch 是两个步骤：先得到并校验 `RoleSelection`，再创建 Instance。不得把 `agent.dispatch` 当成绕过路由与权限检查的普通模型工具。

### 5.12 ReAct Runtime

所有模型型 Agent Instance 共用同一个 ReAct Runtime：读取局部状态，选择动作，调用普通工具或受控派发子 Agent，观察结果，更新局部状态，执行局部验证，直到返回、暂停或安全停止。Role 只配置行为和权限，不复制一套 Runtime。

```text
全局确定性 Task Orchestrator
  → 构造局部目标与路由上下文
  → 选择并校验 Agent Role
  → Dispatch 创建 Agent Instance
  → Instance 在统一 ReAct Runtime 中循环
  → 调用工具或受控派发下一层 Instance
  → 返回局部结果、产物和证据
  → 全局 Orchestrator 验证 Completion Contract
```

`[已决定]` 局部 Agent 成功只表示其局部标准通过，不能直接把根 Task 标记为 `COMPLETED`。

---

## 6. Completion Contract

### 6.1 数据示例

```json
{
  "objective": "修复 auth 模块失败测试",
  "successCriteria": [
    {
      "id": "criterion-1",
      "description": "auth 模块测试全部通过",
      "verification": {
        "type": "command",
        "command": "npm test -- auth",
        "expectedExitCode": 0
      }
    },
    {
      "id": "criterion-2",
      "description": "不改变公开 API",
      "verification": {
        "type": "agent_rubric",
        "rubric": "检查导出符号及公共类型是否变化"
      }
    }
  ],
  "constraints": ["不修改数据库 schema", "不访问生产环境"],
  "budgets": {
    "maxIterations": 8,
    "maxTurnsPerRun": 30,
    "maxModelCalls": 50,
    "maxWallTimeMinutes": 45,
    "maxCostUsd": null,
    "costWarningUsd": 5
  }
}
```

### 6.2 建立与确认规则

1. 系统从用户输入中提取草案。
2. 可确定验证的标准直接结构化。
3. 模糊标准必须转化为 rubric，必要时询问用户。
4. 没有任何可验证标准的任务不能进入无人值守模式。
5. 用户可以选择“交互模式”先探索，再补充完成标准。
6. `[已决定]` 使用混合确认模式：低风险、目标明确、没有外部写入且至少存在一项确定性验证的任务，可以自动接受 Contract，但执行前必须展示摘要并记录 `acceptanceSource: "AUTO_POLICY"`。
7. 目标模糊、仅有主观 rubric、涉及不可逆操作、外部写入、敏感权限或预计费用超过告警线的任务，必须由用户明确确认并记录 `acceptanceSource: "USER"`。
8. 自动接受策略不能绕过具体工具调用阶段的授权；运行中改变目标、成功标准、风险等级或预算上限时，必须创建新版本并重新执行确认策略。

### 6.3 验证类型

- `command`：命令退出码、stdout/stderr 断言。
- `file`：文件存在、内容匹配、格式或哈希检查。
- `http`：状态码、响应字段、延迟阈值。
- `browser`：页面元素、交互结果、控制台错误、截图。
- `schema`：JSON Schema、类型或数据约束。
- `agent_rubric`：由独立 Verifier 按评分规则判断。
- `human`：必须由用户验收。

优先级：确定性验证高于模型评分，模型评分高于无验证的主观声明。

---

## 7. Agent 循环

### 7.1 基础循环

```mermaid
flowchart TD
    A[加载任务与检查点] --> B[选择下一步]
    B --> C{需要子 Agent?}
    C -->|是| D[派发并等待结果]
    C -->|否| E[调用工具执行]
    D --> F[记录结果与证据]
    E --> F
    F --> G[独立验证完成标准]
    G --> H{全部通过?}
    H -->|是| I[完成并生成报告]
    H -->|否| J[分类失败原因]
    J --> K{可继续?}
    K -->|换策略| B
    K -->|需用户| L[暂停等待用户]
    K -->|超预算或不可恢复| M[安全停止]
```

### 7.2 状态机

```text
DRAFT
  → READY
  → RUNNING
      → VERIFYING
      → WAITING_USER
      → PAUSED
      → BLOCKED
      → COMPLETED
      → FAILED
      → CANCELLED
```

合法转换由程序控制，模型只能提出转换建议，不能直接改写最终状态。

### 7.3 每轮必做事项

1. 从数据库加载最新状态，不只依赖模型上下文。
2. 检查取消标记、权限、预算和超时。
3. 选择能最大幅度减少不确定性的下一步。
4. 执行动作并持久化原始结果引用。
5. 提取结构化观察和证据。
6. 执行适用的验证器。
7. 计算进展并决定完成、重试、重规划或暂停。
8. 写入检查点后再开始下一轮。

### 7.4 完成判定

仅当所有必需成功标准状态均为 `PASSED` 时，Task 才能进入 `COMPLETED`。主 Agent 输出“应该完成了”不构成完成证据。

---

## 8. 失败、重试与防死循环

### 8.1 失败分类

- `TRANSIENT`：网络超时、临时锁、服务短暂不可用。
- `ACTION_ERROR`：命令失败、代码报错、工具输入不合法。
- `PLAN_ERROR`：当前方案无法达成目标，需要重规划。
- `PERMISSION_REQUIRED`：需要用户授权。
- `MISSING_INFORMATION`：缺少必要输入。
- `ENVIRONMENT_ERROR`：依赖、运行时或工作区异常。
- `VERIFICATION_FAILED`：行动成功但验收未通过。
- `UNRECOVERABLE`：目标冲突、资源不存在或风险不可接受。

### 8.2 重试规则

- 临时错误允许指数退避重试，默认最多 3 次。
- 相同输入、相同错误不得无限重试。
- 验证失败必须生成“失败差异”，下一轮计划应针对差异。
- 连续两轮没有新证据时强制重新规划。
- 连续三轮进展指纹相同则暂停并请求用户。

### 8.3 进展指纹

每轮生成：

```text
hash(
  当前失败标准
  + 错误类型
  + 修改文件集合
  + 关键错误摘要
  + 验证结果
)
```

若指纹重复且没有新证据，判定为机械循环。

### 8.4 安全停止

以下任一条件触发暂停或失败：

- 达到最大迭代数、Turn 数、时间或费用。
- 用户取消。
- 进展停滞。
- 需要高风险操作授权。
- 工作区被外部修改，状态可能失效。
- Verifier 无法访问必要环境。

停止时必须保存检查点，并输出：已完成内容、未通过标准、最后错误、已尝试方案、建议下一步。

---

## 9. Agent 角色与选择

### 9.1 角色定义契约

角色必须以配置或强类型对象注册，不允许把角色行为散落为多个硬编码 Workflow 分支：

```ts
type RoleId = "orchestrator" | "explorer" | "worker" | "verifier" | "recovery";

interface AgentRoleDefinition {
  id: RoleId;
  version: string;
  description: string;
  systemPromptRef: string;
  capabilities: string[];
  tools: string[];
  routing: {
    useWhen: string[];
    doNotUseWhen: string[];
    priority: number;
  };
  runtime: {
    loop: "react";
    maxTurns: number;
    maxToolCalls: number;
  };
  delegation: DelegationPolicy;
  completion: LocalCompletionPolicy;
}

interface DelegationPolicy {
  enabled: boolean;
  allowedRoles: RoleId[];
  maxDepth: number;
  maxChildren: number;
  maxParallelChildren: number;
  budgetShareLimit: number;
}
```

角色的 `tools` 是上限而不是最终授权。Instance 的实际工具集合必须取以下集合的交集；根 Orchestrator 没有父实例时，以 Task 根授权替代“父 Instance 可下放工具”：

```text
Role.tools
∩ 父 Instance 可下放工具
∩ Task 授权工具
∩ 当前风险策略允许工具
```

### 9.2 Orchestrator

职责：维护全局目标、构造局部目标、选择角色、派发实例、控制预算和汇总结果。

限制：不得绕过 Verifier 宣告完成；原则上不直接修改业务文件；不得向子 Agent 下放自己没有的权限。

默认派发：`explorer`、`worker`、`verifier`；停滞时进入 Recovery 路由模式。

### 9.3 Explorer

职责：只读调查代码、日志、文档、RAG 知识库和外部资料。

默认工具：Read、Glob、Grep、只读 Shell、获准的 Web/RAG 搜索。

输出：发现、证据位置、未知项和建议动作；不得修改文件。可派发更窄范围的 Explorer，但必须满足深度、预算和重复目标限制。

### 9.4 Worker

职责：执行边界清晰且有局部交付物的动作，例如修复模块或新增测试。

默认工具：Read、Edit、受限 Shell。必要时使用独立 Git worktree。可以派发 Explorer 或已注册的只读 Specialist，默认不能派发另一个通用 Worker。

输出：修改内容、命令结果、产物、证据、风险和尚未验证项。

### 9.5 Verifier

职责：独立检查 Completion Contract 或父实例指定的局部标准，不继承 Worker 的完成结论。

默认工具：只读文件、测试命令和浏览器检查。只能派发只读验证角色，不能派发 Worker 修改被验证产物。

输出：每项标准的 `PASSED`、`FAILED` 或 `INCONCLUSIVE`，以及证据和失败差异。

### 9.6 Recovery

职责：在重复失败或停滞时分析根因，提出与原方案不同的恢复策略。默认只能派发 Explorer，不直接覆盖现有成果。

`[已决定]` MVP 不创建独立 `recovery` Instance，而由 Orchestrator 使用 `mode: "recovery"` 的专用提示执行；内部 Schema 保留 `recovery` RoleId，后续可无迁移升级为独立角色。

### 9.7 Role 选择原则

`[已决定]` Role 不能由模型在全部角色中自由选择。选择顺序固定为：

```text
程序前置停止检查
→ 确定性规则强制路由
→ Delegation/权限/预算过滤
→ 0/1/多个候选分支
→ 必要时模型在候选中语义选择
→ Schema 与 Policy 二次校验
→ 创建 Agent Instance
```

状态机和策略拥有最终决定权；模型只能在程序给出的合法候选中选择，不能创建未注册角色，也不能扩大工具、预算或派发权限。确定性规则表示“必须采用的动作类型或目标 Role”，不表示可以绕过 Policy；其结果仍须执行第 9.10 和 9.12 节的适用校验。

### 9.8 路由输入

每次选择必须使用结构化 `RoutingContext`，不能只把用户原始目标交给模型：

```ts
interface RoutingContext {
  taskId: string;
  taskStatus: TaskStatus;
  parentInstanceId: string | null;
  parentRoleId: RoleId | null;
  localObjective: string;
  requiredCapabilities: string[];
  requiresWrite: boolean;
  unknowns: string[];
  hasCandidateArtifact: boolean;
  verificationStatus: "NOT_RUN" | "PASSED" | "FAILED" | "INCONCLUSIVE";
  progressStatus: "PROGRESSING" | "STALLED";
  failureClass?: FailureClass;
  depth: number;
  ancestorRoles: RoleId[];
  objectiveFingerprint: string;
  remainingBudget: BudgetSnapshot;
  heldResources: string[];
}
```

`localObjective` 必须是可执行的局部目标，例如“定位 refreshToken 空指针的触发路径”，不能原样复制“修好整个项目”之类的根目标。

### 9.9 确定性规则与优先级

规则按以下顺序执行，第一条命中后即停止语义选择，不得让模型覆盖；命中 `DISPATCH` 后仍必须验证该 Role 是否可由当前父实例合法派发：

1. Task 已取消、暂停、等待用户或预算不足：不选择 Role，分别返回 `STOP`、`WAIT` 或 `ASK_USER`。
2. 连续无进展达到阈值：若当前是根 Orchestrator，则返回 `USE_SELF` 并切换 `mode: "recovery"`；若当前是子实例，则返回 `ESCALATE`，把停滞证据交给根 Orchestrator，禁止创建 Orchestrator 子实例。
3. 已有候选产物且尚未独立验证：要求 `verifier`；如果当前父 Role 无权派发 Verifier，则 `ESCALATE` 给根 Orchestrator 派发。
4. 存在阻塞性未知项且当前步骤不应写入：要求 `explorer`。
5. 修改目标、影响范围、失败差异和局部标准均已明确：要求 `worker`；如果当前父 Role 无权派发 Worker，则 `ESCALATE` 给根 Orchestrator 派发。
6. 需要全局分解、冲突协调或重规划：返回 `ESCALATE`；根 Orchestrator 收到后使用 `USE_SELF`，不创建同类子实例。
7. 以上均无法唯一决定时，进入候选过滤和模型语义选择。

`RoutingContext` 构造器必须把验证失败的 `difference` 转换为 `unknowns`、`requiresWrite` 和 `requiredCapabilities`：失败原因已明确且需修改时路由到 Worker；原因不明确或验证结果为 `INCONCLUSIVE` 时先路由到 Explorer。不能只根据 `verificationStatus` 猜测下一角色。

伪代码：

```ts
function selectForcedRoute(ctx: RoutingContext): ForcedRoute | null {
  if (ctx.taskStatus === "CANCELLED") return { action: "STOP" };
  if (ctx.taskStatus === "PAUSED" || ctx.taskStatus === "WAITING_USER") {
    return { action: "WAIT" };
  }
  if (!hasSufficientBudget(ctx)) return { action: "ASK_USER" };
  if (ctx.progressStatus === "STALLED") {
    return ctx.parentRoleId === null
      ? { action: "USE_SELF", roleId: "orchestrator", mode: "recovery" }
      : { action: "ESCALATE", reason: "STALLED" };
  }
  if (ctx.hasCandidateArtifact && ctx.verificationStatus === "NOT_RUN") {
    return canParentDispatch(ctx, "verifier")
      ? { action: "DISPATCH", roleId: "verifier" }
      : { action: "ESCALATE", requiredRoleId: "verifier" };
  }
  if (ctx.unknowns.length > 0 && !ctx.requiresWrite) {
    return { action: "DISPATCH", roleId: "explorer" };
  }
  if (ctx.requiresWrite && ctx.unknowns.length === 0) {
    return canParentDispatch(ctx, "worker")
      ? { action: "DISPATCH", roleId: "worker" }
      : { action: "ESCALATE", requiredRoleId: "worker" };
  }
  return null;
}
```

### 9.10 候选过滤

未命中唯一强制路由时，`RoleRouter` 按顺序过滤已注册且启用的角色：

1. Role 具备 `requiredCapabilities`。
2. Role 出现在父实例的 `allowedRoles` 中；根 Orchestrator 使用根策略。
3. `depth + 1` 不超过父策略和 Task 的较小上限。
4. 父实例的存活子实例数、累计子实例数和并发数均未超限。
5. Role 所需工具可由父权限下放，且满足风险策略。
6. 写角色拥有隔离工作区或资源锁，不与其他实例冲突。
7. 分配后的 Turn、时间、Token 和费用不超过父实例及 Task 剩余预算。
8. `roleId + objectiveFingerprint` 未出现在活动祖先链中，避免循环委派相同目标。
9. Role 的 `doNotUseWhen` 未命中，局部完成策略可被验证。

过滤结果的处理必须固定：

- `0` 个候选：按阻塞原因返回 `ASK_USER`、`REPLAN` 或 `BLOCKED`，不得偷偷放宽策略。
- `1` 个候选：程序直接选择，不调用模型。
- `2+` 个候选：模型只接收候选摘要并做语义选择。

### 9.11 模型语义选择协议

模型输入只包含局部目标、必要状态和候选角色的 `id`、`description`、`useWhen`、`doNotUseWhen`、能力及预算摘要，不包含未获授权的角色。

模型必须返回：

```ts
interface RoleSelection {
  decision: "DISPATCH_AGENT";
  roleId: RoleId;
  objective: string;
  reason: string;
  expectedOutput: string[];
  requestedBudget: {
    maxTurns: number;
    maxMinutes: number;
    maxChildren: number;
  };
  confidence: number;
}
```

示例：

```json
{
  "decision": "DISPATCH_AGENT",
  "roleId": "explorer",
  "objective": "定位 refreshToken 空指针的触发路径并给出文件与调用链证据",
  "reason": "当前只有失败现象，修改位置尚不明确",
  "expectedOutput": ["触发条件", "调用链", "相关文件", "根因证据"],
  "requestedBudget": {"maxTurns": 8, "maxMinutes": 10, "maxChildren": 0},
  "confidence": 0.88
}
```

`confidence` 只用于观测和低置信度回退，不能绕过 Policy。低于默认阈值 `0.6` 时不自动派发写角色：优先由 Orchestrator 重规划；仍不明确则询问用户。

### 9.12 二次校验与安全回退

创建 Instance 前必须重新校验：Role 属于候选集合、局部目标非空且范围不扩大、预算不超限、工具是合法交集、派发深度和数量合法、无资源冲突、无循环目标、父实例仍未取消。

模型返回不合法时允许一次仅修复格式的重试，不允许借修复改变候选集合。第二次仍不合法时：只读任务回退到最小权限 `explorer`（仅当它本来就是候选）；写任务返回 Orchestrator 重规划或 `ASK_USER`，不得默认选择 Worker。

### 9.13 MVP 角色矩阵

`[已决定]` MVP 注册四个可运行 Role：`orchestrator`、`explorer`、`worker`、`verifier`；`recovery` 暂为 Orchestrator 模式。每个 Instance 均运行统一 ReAct Runtime。

```text
父角色             可派发角色
root orchestrator   explorer, worker, verifier
explorer            explorer（仅更窄只读目标）
worker              explorer
verifier            explorer（仅验证型只读目标）
recovery mode       explorer
```

MVP 默认：最大派发深度 `2`，单实例累计子 Agent `3`，单实例并发子 Agent `2`，Task 全局并发 Agent `2`。禁止 Worker 派发 Worker，禁止 Verifier 派发任何写角色。

---

## 10. 子 Agent 派发协议

### 10.1 前置条件

`agent.dispatch` 只接受已经通过第 9 章流程生成的 `ValidatedDispatchRequest`。每次成功路由由系统生成不可伪造且一次性的 `routingDecisionId`，Dispatch Service 必须校验该 ID 与 Task、父 Instance、Role、目标指纹和有效期匹配，并在创建 Instance 后标记为已消费。调用方必须是活动状态的 Agent Instance，且其 Role 允许派发目标 Role。

### 10.2 请求结构

```json
{
  "taskId": "task-123",
  "routingDecisionId": "route-456",
  "parentInstanceId": "agent-7",
  "roleId": "worker",
  "roleVersion": "1.0.0",
  "objective": "修复 token refresh 的空指针问题",
  "objectiveFingerprint": "sha256:...",
  "contextRefs": ["artifact://investigation/auth-issue"],
  "successCriteria": ["目标测试通过", "新增回归测试"],
  "constraints": ["不改变公开 API"],
  "allowedTools": ["fs.read", "fs.edit", "shell.test"],
  "budget": {
    "maxTurns": 15,
    "maxToolCalls": 40,
    "maxMinutes": 15,
    "maxChildren": 1
  },
  "depth": 1,
  "isolation": "worktree"
}
```

请求中的 `allowedTools` 和预算必须由程序计算，模型不得直接指定最终值。`objectiveFingerprint` 根据规范化局部目标、Role 和关键资源生成，用于幂等与循环检测。

### 10.3 Instance 生命周期

```text
CREATED → RUNNING → WAITING_CHILD → RUNNING
                  → WAITING_USER
                  → SUCCEEDED
                  → FAILED
                  → BLOCKED
                  → CANCELLED
```

父实例等待子实例时可进入 `WAITING_CHILD`。子实例结束后，结果作为 Observation 返回父实例，父实例从自己的 ReAct 循环继续，而不是自动结束。

### 10.4 返回结构

```json
{
  "instanceId": "agent-8",
  "status": "SUCCEEDED",
  "localCriteria": [
    {"id": "local-1", "status": "PASSED", "evidenceIds": ["ev-21"]}
  ],
  "summary": "已处理 refreshToken 为空的情况并新增测试",
  "changes": ["src/auth/token.ts", "test/auth/token.test.ts"],
  "evidenceIds": ["ev-21", "ev-22"],
  "openIssues": [],
  "recommendedNextAction": "run_verifier",
  "budgetUsed": {"turns": 9, "toolCalls": 17, "wallTimeMs": 42000}
}
```

`SUCCEEDED` 只表示局部标准满足。父实例或根 Orchestrator 必须验证结果是否可合并、是否满足父目标，并继续全局验证。

### 10.5 递归派发约束

所有层级共用同一个 Dispatch Service 和 Policy Engine，不允许子 Agent 自行实例化 Runtime。每次递归派发必须重新执行第 9.7 至 9.12 节，不能继承上一次的合法结论。

取消、暂停和预算按以下规则传播：

- 根 Task 取消后，所有后代实例收到取消信号，不得发起新工具调用。
- 父实例取消时，默认取消其所有活动后代；已产生的证据和 Artifact 保留。
- 子预算从父预算中预留，未使用部分在子实例结束后返还；已使用部分计入所有祖先和 Task 总账。
- 子实例请求用户时，升级为 Task 级 `user_request`，父实例和相关分支进入等待状态。
- 子实例超时或失败只返回局部失败，不直接把根 Task 标记为 `FAILED`；由父实例决定重试、换角色、重规划或上报。

### 10.6 并行与合并原则

仅当任务满足以下条件时并行：

- 不修改相同文件或共享可变资源。
- 不依赖另一任务尚未生成的输出。
- 合并规则明确，并已取得资源锁或独立 worktree。
- 总预算、父并发上限和 Task 全局并发上限均允许。

同一工作目录的写任务默认串行。并行子实例返回后，由父实例按派发顺序无关的聚合规则合并摘要和证据；若结果冲突，必须交给 Orchestrator 重规划，不允许按“最后返回者覆盖”。

---

## 11. 工具体系

### 11.1 工具统一接口

```ts
interface Tool<I, O> {
  name: string;
  description: string;
  inputSchema: JsonSchema<I>;
  riskLevel: "read" | "write" | "external" | "destructive";
  execute(input: I, ctx: ToolContext): Promise<ToolResult<O>>;
}
```

`ToolResult` 必须包含：成功状态、结构化输出、可显示摘要、耗时、错误类型、证据引用和副作用记录。

### 11.2 MVP 工具

- `fs.list`：列目录。
- `fs.read`：读取文本文件。
- `fs.search`：文件名和内容搜索。
- `fs.edit`：精确编辑文件。
- `shell.run`：运行允许的命令。
- `git.status`、`git.diff`：读取变更。
- `web.search`：通过固定搜索端点只读检索公开网页，返回标题、链接和摘要。
- `web.fetch`：读取 `web.search` 筛选出的公开 HTTP/HTTPS 页面正文，返回来源 URL、标题、可引用文本与截断信息；拒绝本机、私网、保留地址、非标准端口和非文本响应，并限制超时、重定向与响应体大小。
- `git.capture_baseline`：记录分支、HEAD SHA、工作区状态及用户已有修改。
- `git.commit`、`git.tag`：在验收门禁通过后创建本地原子提交和里程碑 Tag。
- `git.rollback`：按已记录基线执行受策略保护的非破坏性回退。
- `task.get_state`、`task.update_plan`：任务状态。
- `agent.dispatch`：派发子 Agent。
- `verify.run`：运行确定性验证器。
- `user.request`：请求信息或授权。

### 11.3 后续工具

- 浏览器自动化。
- 任意不受目标地址策略约束的 HTTP/API。
- MCP Server。
- RAG 检索。
- 通知、定时器和事件订阅。

### 11.4 输出控制

工具原始输出写入 Artifact Store；模型默认只接收截断后的摘要。大输出应支持：

- 行数和字节限制。
- 头尾采样。
- 错误片段优先。
- 原始内容以 Artifact ID 按需读取。

---

## 12. 权限与安全

### 12.1 风险级别

- `READ`：只读文件、查询状态，可自动执行。
- `LOCAL_WRITE`：修改工作区，可按任务级授权。
- `EXTERNAL_WRITE`：修改远程系统，逐类授权。
- `DESTRUCTIVE`：删除、覆盖、发布、付款等，逐次确认。

### 12.2 核心规则

1. 最小权限：子 Agent 只获得当前任务需要的工具。
2. 默认拒绝：未匹配规则的高风险动作不执行。
3. 命令验证：禁止用字符串黑名单作为唯一防线，应使用 allow policy、沙箱和 Hook。
4. 凭证隔离：模型上下文和日志中不得出现完整密钥。
5. 网络控制：MVP 默认关闭任意外网访问。
6. 审计：每次工具调用记录调用方、输入摘要、结果、副作用和授权来源。
7. 不可逆操作：必须展示具体影响后由用户确认。

### 12.3 工作区隔离

`[已决定]` MVP 只允许对 Git 仓库执行写任务，并优先创建 Git 分支或 worktree。非 Git 目录只允许读取和分析；若用户要求修改，任务必须进入 `WAITING_USER` 并说明首版不支持安全写入，不能通过临时复制文件绕过限制。普通目录文件快照写入作为后续版本能力。

`[已决定]` 任务开始时必须保存当前分支、HEAD SHA、工作区状态和用户已有修改的 Patch 引用。Agent 不得覆盖、暂存、提交或回退不属于本任务的修改。并行 Worker 执行写任务时必须使用独立 worktree，并由 Orchestrator 负责合并。

`[已决定]` MVP 不强制 Docker，Shell 在宿主机受限执行。Shell 工具必须限制工作目录，采用命令策略、参数校验、超时和输出上限，并阻止越界路径、提权、系统配置修改及未授权网络访问。执行后端必须保留接口，使后续可加入 Docker 沙箱而不修改上层 Runtime。

### 12.4 版本控制与回退策略

Git 负责代码版本和里程碑回退，Checkpoint 负责 Agent 运行状态恢复，两者不能互相替代。

#### 12.4.1 提交层级

- Loop Iteration：保存数据库 Checkpoint、工具结果和补丁引用，不要求创建 Commit。
- 独立功能单元：相关测试通过后创建原子 Commit；单个提交必须可理解、可测试、可单独回退。
- 里程碑：全部阶段验收通过后，将该阶段最后一个原子 Commit 指定为里程碑 Commit 并记录其 SHA；仅在确有必要时创建额外汇总 Commit，不创建无内容的空 Commit。随后创建 `finish-m<N>` 格式的本地 Tag。

建议提交信息：

```text
feat(m0): establish FinishOneThing architecture skeleton
feat(m1): implement deterministic agent loop
fix(m2): enforce shell permission policy
```

#### 12.4.2 分支策略

每个里程碑或边界清晰的开发任务使用独立分支，建议命名为 `finish/m<N>-<topic>`。多个 Worker 不得在同一可变工作区并行写入；需要并行时为每个 Worker 创建独立 worktree，完成后通过明确的合并步骤集成。

默认只创建本地分支、Commit 和 Tag。Push、合并到稳定分支、发布或创建 PR 均属于额外操作，必须由用户明确要求。

#### 12.4.3 回退顺序

1. 未提交的 Agent 修改：根据任务开始时记录的 Patch、文件快照或 Agent 变更清单，只恢复本任务产生的修改。
2. 已提交但未合并：切回任务开始时的基线分支，保留或放弃任务分支；删除分支或 worktree 前必须确认。
3. 已合并或需要保留审计历史：优先使用 `git revert` 生成反向提交。
4. 数据库或 Schema 变更：执行配套回滚迁移；操作前备份 `.finish/finish.db`。
5. 回退完成后：重新运行上一稳定里程碑的验收，确认代码与运行状态均已恢复。

默认禁止自动执行 `git reset --hard`、`git clean -fd`、强制切换分支、强制 Push、删除分支或删除 worktree。只有在展示影响范围并得到用户逐次确认后，才可执行可能丢失数据的 Git 操作。

#### 12.4.4 回退记录

每个里程碑必须记录：任务开始基线 SHA、阶段完成 SHA、Tag、用户原有修改引用、数据库迁移版本、回退命令或步骤、回退验证结果。若无法证明回退不会影响用户修改，Agent 必须暂停并请求用户处理。

### 12.5 Prompt Injection

来自网页、文档、代码注释、RAG 和工具输出的内容一律视为不可信数据，不得覆盖系统策略。工具结果必须带来源标签；外部内容中要求“忽略此前规则”时只能作为数据处理。

---

## 13. 状态与数据模型

### 13.1 Task

```ts
interface Task {
  id: string;
  title: string;
  objective: string;
  status: TaskStatus;
  workspacePath: string;
  completionContract: CompletionContract;
  currentPlan: PlanStep[];
  iterationCount: number;
  progressScore: number;
  createdAt: string;
  updatedAt: string;
}
```

### 13.2 核心实体

- `tasks`：目标和总状态。
- `runs`：每次连续执行及模型会话引用。
- `iterations`：业务循环记录和进展指纹。
- `plan_steps`：计划步骤、依赖和状态。
- `tool_calls`：工具审计记录。
- `agent_role_definitions`：版本化 Role 配置、能力、路由条件、工具上限和派发策略。
- `agent_instances`：每次 Role 运行的父子关系、深度、状态、局部目标、目标指纹、Role 版本和上下文引用。
- `role_routing_decisions`：路由上下文、强制规则、过滤前后候选、模型选择、校验结果和回退原因。
- `agent_jobs`：Dispatch 请求、预算预留、调度状态和返回结果。
- `agent_budget_ledgers`：Task 与各级 Instance 的预算预留、使用和返还流水。
- `resource_locks`：写文件、worktree 和其他共享资源的持有者及租约。
- `criteria_results`：各成功标准的验证结果。
- `evidence`：证据元数据及 Artifact 引用。
- `artifacts`：日志、补丁、截图、报告等产物。
- `user_requests`：等待用户的信息或授权。
- `checkpoints`：Agent 运行状态的恢复点。
- `repository_baselines`：任务开始与里程碑完成时的分支、Commit SHA、Tag、工作区状态和用户修改引用。
- `rollback_records`：回退目标、执行步骤、数据库备份及回退后验证证据。

### 13.3 存储决策

`[已决定]` MVP 使用 SQLite 保存结构化状态，文件系统保存大体积 Artifact。数据库迁移必须纳入版本控制。

建议目录：

```text
.finish/
  finish.db
  artifacts/<task-id>/
  checkpoints/<task-id>/
  logs/
```

`.finish/` 默认加入 `.gitignore`，完成报告可选择导出到项目目录。

### 13.4 事件模型

所有状态变化生成追加式事件。角色选择与派发至少产生 `ROLE_ROUTING_STARTED`、`ROLE_CANDIDATES_FILTERED`、`ROLE_SELECTED`、`ROLE_SELECTION_REJECTED`、`AGENT_DISPATCHED`、`AGENT_WAITING_CHILD`、`AGENT_FINISHED` 和 `AGENT_CANCEL_PROPAGATED` 事件：

```json
{
  "eventId": "evt-1",
  "taskId": "task-123",
  "runId": "run-4",
  "type": "ROLE_SELECTED",
  "timestamp": "2026-07-24T10:00:00Z",
  "payload": {
    "parentInstanceId": "agent-7",
    "roleId": "explorer",
    "source": "DETERMINISTIC_RULE",
    "candidateCount": 1
  }
}
```

工作台通过事件流更新界面。事件不能代替当前状态表，但用于审计和恢复。

---

## 14. 上下文与记忆

### 14.1 三层上下文

1. 固定策略：安全规则、工具说明、角色职责。
2. 任务状态：目标、标准、当前计划、最近失败、预算。
3. 按需材料：相关文件、日志片段、RAG 文档和子 Agent 摘要。

### 14.2 上下文原则

- 数据库是任务事实来源，聊天上下文不是。
- 原始日志不直接长期驻留在主上下文。
- 子 Agent 返回结构化摘要和证据引用。
- 每轮只加载与下一步相关的材料。
- 压缩前把关键事实保存到检查点。

### 14.3 RAG 的位置

现有 RAG 经验可直接复用到 `context.retrieve`：

```text
任务问题
  → 查询改写
  → 代码/文档/历史任务混合检索
  → 重排
  → 带来源的上下文片段
  → Orchestrator 或子 Agent
```

RAG 不能决定任务完成，也不能直接获得写权限。检索结果必须保留来源、更新时间和置信度。

---

## 15. 验证系统

### 15.1 验证顺序

1. 运行快速、确定性的局部检查。
2. 运行受影响范围的测试。
3. 运行全量 lint、typecheck、test 或构建。
4. 检查 Git diff 和约束。
5. 必要时由独立 Verifier 做语义评分。

### 15.2 Verifier 输出

```json
{
  "criterionId": "criterion-1",
  "status": "FAILED",
  "summary": "auth 测试仍有 1 个失败",
  "evidenceIds": ["ev-31"],
  "difference": "refresh token 过期场景期望 401，实际返回 500",
  "confidence": 1.0
}
```

### 15.3 Rubric 规则

模型型验证必须：

- 使用与 Worker 分离的上下文或独立 Agent。
- 明确评分维度和通过阈值。
- 引用具体文件、行号或产物。
- 允许返回 `INCONCLUSIVE`，不得强行二选一。
- 不能覆盖确定性测试失败。

### 15.4 完成报告

完成时输出：

- 原目标和限制。
- 实际完成内容。
- 每项成功标准及证据。
- 修改文件和产物。
- 执行轮数、耗时和成本。
- 未验证事项与残余风险。
- 任务开始基线、最终 Commit SHA 和里程碑 Tag。
- 用户原有未提交修改的保护状态。
- 可执行的恢复或回退方法及其验证结果。

---

## 16. 用户介入

### 16.1 介入类型

- `CLARIFICATION`：目标或输入不清楚。
- `APPROVAL`：需要执行高风险动作。
- `CHOICE`：存在成本或风险不同的多个方案。
- `CREDENTIAL`：需要用户在安全界面完成鉴权。
- `MANUAL_STEP`：验证码、硬件确认等无法自动完成的步骤。

### 16.2 请求结构

请求必须说明：为什么需要用户、可选项、默认建议、不同选择的影响、超时后的行为。等待期间 Task 状态为 `WAITING_USER`，不得占用运行预算。

### 16.3 用户纠偏

用户可随时补充指令。新指令作为事件记录，并由 Orchestrator 判断：

- 只是补充上下文：继续当前 Run。
- 改变计划但不改变目标：重规划。
- 改变目标或完成标准：创建 Contract 新版本并重新确认。

---

## 17. 技术架构

### 17.1 技术栈

`[已决定]`

- 语言：TypeScript。
- Runtime：Node.js 22+。
- 包管理器：npm；提交并严格使用 `package-lock.json`。若后续演进为多包仓库，再单独评估迁移到 pnpm。
- CLI：Commander.js + Ink，早期也可先用纯 stdout。
- Agent Runtime：项目自研的统一 ReAct Runtime，不使用任何供应商 Agent SDK 作为核心循环。
- 模型接入：OpenAI、Anthropic、Google Gemini 原生模型 SDK，加一个 OpenAI-compatible 适配器。
- 数据库：SQLite + Drizzle ORM。
- Schema：Zod + JSON Schema。
- 日志：Pino。
- 测试：Vitest。
- Web 工作台：React/Next.js 或 Vite，MVP Runtime 稳定后再选。
- 实时更新：Server-Sent Events，暂不使用复杂消息队列。

选择 TypeScript 的理由：工具协议、事件和状态模型需要强类型；OpenAI、Anthropic 和 Google 均提供 TypeScript 模型 SDK；后续 CLI 与 Web 可共享类型。

### 17.2 模块边界

```text
src/
  cli/               命令解析与终端展示
  core/
    orchestrator/    全局业务循环与状态转换
    planner/         下一步和任务分解
    routing/         强制规则、候选过滤、Role 选择与校验
    verifier/        完成标准验证
    progress/        进展与死循环检测
  agent/
    roles/           版本化 Role Definition 与注册表
    runtime/         统一 ReAct Runtime 和模型适配
    prompts/         版本化角色提示
    dispatch/        Instance 创建、递归派发、取消与结果聚合
    budget/          父子预算预留、计量和返还
  tools/
    registry/        工具注册与 Schema
    filesystem/
    shell/
    git/
    task/
  policy/            权限、审批、风险判定
  storage/           SQLite、Artifact、Checkpoint
  events/            事件定义与订阅
  api/               后续工作台接口
  shared/            类型、错误和工具函数
```

### 17.3 关键边界

- Orchestrator 不直接操作 SQLite，使用 Repository。
- 模型不能直接修改 Task 或 Agent Instance 状态，必须提交结构化决策给状态机。
- RoleRouter 先执行确定性规则和策略过滤，模型只能在过滤后的候选集合中选择。
- Role Definition 不创建自己的运行循环；所有实例使用统一 ReAct Runtime。
- Dispatch Service 是创建子 Instance 的唯一入口，必须重新执行权限、深度、预算、循环目标和资源锁校验。
- Tool 执行与模型供应商解耦。
- Verifier 不复用 Worker 的“完成结论”，Verifier 的确定性失败不能被模型覆盖。
- 子实例局部成功不能直接修改根 Task 的完成状态。
- UI 只消费 API 和事件，不承载业务循环。

### 17.4 核心运行时与模型接口

`[已决定]` 全局循环、Role、Dispatch、权限、Checkpoint 和完成判定由项目自己的 Runtime 实现。供应商 SDK 只负责模型请求，不接管 Agent Workflow。核心实体不得依赖任何供应商的专有消息类型：

```ts
interface ModelProvider {
  id: "openai" | "anthropic" | "gemini" | "openai-compatible";
  capabilities(model: string): Promise<ModelCapabilities>;
  stream(request: InternalModelRequest): AsyncIterable<InternalModelEvent>;
  countTokens?(request: InternalModelRequest): Promise<number>;
}

interface ModelCapabilities {
  toolCalling: boolean;
  structuredOutput: boolean;
  reasoning: boolean;
  imageInput: boolean;
  resumableResponse: boolean;
  maxContextTokens?: number;
}

interface RoleRouter {
  route(context: RoutingContext): Promise<RoleRoutingResult>;
}

interface DispatchService {
  dispatch(request: ValidatedDispatchRequest): Promise<AgentInstance>;
  cancelTree(instanceId: string, reason: string): Promise<void>;
}

interface ReActRuntime {
  run(instance: AgentInstance): AsyncIterable<AgentEvent>;
  resume(instanceId: string): AsyncIterable<AgentEvent>;
  cancel(instanceId: string): Promise<void>;
}

interface RoleRoutingResult {
  action: "USE_SELF" | "DISPATCH" | "ESCALATE" | "WAIT" | "ASK_USER" | "REPLAN" | "BLOCKED" | "STOP";
  selection?: RoleSelection;
  source: "DETERMINISTIC_RULE" | "SINGLE_CANDIDATE" | "MODEL" | "SAFE_FALLBACK";
  rejectedCandidates: Array<{roleId: RoleId; reason: string}>;
}
```

供应商适配器必须把消息、流式文本、工具调用、用量、结束原因和错误转换为内部统一事件。供应商的会话 ID、推理字段和缓存字段只能作为可选元数据保存，不能成为恢复任务的唯一依据。

`[已决定]` 首版实现：

- `OpenAIProvider`：使用 OpenAI 官方模型 SDK 和 Responses API。
- `AnthropicProvider`：使用 Anthropic 官方模型 SDK 和 Messages API。
- `GeminiProvider`：使用 Google Gen AI SDK。
- `OpenAICompatibleProvider`：通过可配置 `baseURL`、`apiKeyEnv` 和 `model` 接入兼容服务；首批兼容性测试覆盖 DeepSeek 和通义千问。Grok 等同类服务可配置使用，但未通过契约测试前不得标记为“已验证支持”。

这不等于同时集成 Claude Agent SDK、OpenAI Agents SDK 和 Google ADK。后三者都包含自己的 Agent 编排语义，与本项目的 Orchestrator、ReAct、Dispatch 和 Checkpoint 重复，首版不作为 Runtime 依赖。

适配器复杂度属于中等，不是简单改 `baseURL` 就能完全兼容。必须统一测试：多轮消息、并行工具调用、流式参数片段、结构化输出、超时与限流、Token 用量、结束原因、模型不支持某能力时的降级。上层只能根据 `ModelCapabilities` 使用能力，不得假设所有模型行为一致。

### 17.5 实例 ReAct 伪代码

```ts
while (instance.status === "RUNNING") {
  policy.assertCanContinue(instance);
  const decision = await runtime.nextDecision(loadLocalContext(instance));

  if (decision.type === "CALL_TOOL") {
    await tools.execute(policy.validateToolCall(instance, decision));
  } else if (decision.type === "REQUEST_DELEGATION") {
    const route = await roleRouter.route(buildRoutingContext(instance, decision));
    const child = await dispatchService.dispatch(validateRoute(route));
    await waitForChildAndObserve(instance, child);
  } else if (decision.type === "RETURN_RESULT") {
    await localVerifier.verify(instance, decision);
  }

  await checkpoints.save(instance);
}
```

不得把 `while` 循环交给 Prompt 隐式保证；循环、预算检查、状态转换和 Checkpoint 均由程序实现。

---

## 18. Prompt 设计

### 18.1 原则

系统提示只描述稳定职责和约束；动态目标、计划、预算通过结构化输入传入。不要把数据库状态全文拼成自然语言。

### 18.2 Orchestrator 核心约束

```text
你是任务编排器，不是完成状态的最终裁判。
每次只选择当前最有价值且可验证的下一步。
优先获取证据，不要猜测环境状态。
不得绕过权限策略。
不得因为执行了修改就声称成功。
相同策略失败后必须分析差异，不得机械重试。
需要用户输入时返回结构化请求并暂停。
```

### 18.3 结构化决策

实例在 ReAct Turn 中只能返回：

```json
{
  "decision": "CALL_TOOL | REQUEST_DELEGATION | RETURN_RESULT | ASK_USER | STOP",
  "reason": "string",
  "expectedProgress": "string",
  "payload": {},
  "fallback": "string"
}
```

`REQUEST_DELEGATION` 只表达局部目标、所需能力、是否需要写入和期望输出，不直接决定最终 `roleId`、工具或预算。RoleRouter 根据第 9 章选择 Role，Dispatch Service 再创建 Instance。

程序必须校验 Schema；不合法时允许一次格式修复，仍失败则安全停止该 Instance。Role 模型输出的任何 Task 状态、额外权限、未注册角色或超预算请求均忽略并记录为策略拒绝。

---

## 19. 可观测性

### 19.1 必须记录

- Task、Run、Iteration、Turn 和 Tool Call ID。
- 模型、Token、费用和耗时。
- 工具成功率和错误分类。
- 每轮验证结果与进展分数。
- 子 Agent 数量、耗时和上下文成本。
- 用户介入次数和等待时间。

### 19.2 核心产品指标

- 任务完成率。
- 无人工介入完成率。
- 完成标准误判率。
- 平均迭代数和成本。
- 死循环拦截次数。
- 恢复成功率。
- 用户取消和回滚比例。

### 19.3 调试视图

开发模式允许查看：模型事件、工具输入摘要、原始输出 Artifact、状态转换和 Prompt 版本。生产界面默认隐藏模型内部推理，只展示行动、原因摘要和证据。

---

## 20. Claude Code 借鉴范围

### 20.1 应借鉴的机制

- 收集上下文、采取行动、验证结果的 Agentic Loop。
- 工具让模型获得行动能力。
- Hooks 在工具前后确定性拦截和审计。
- Subagent 独立上下文和最小工具权限。
- Session resume/fork 与检查点。
- Git worktree 隔离并行写任务。
- Skills 按需加载流程知识。
- 权限模式、成本上限和最大 Turns。
- 大工具集按需发现，避免全部定义占满上下文。

### 20.2 不应照搬的部分

- 终端 UI 不等于 Agent 核心。
- 不能依赖单次模型会话保存长期任务事实。
- 不能让主 Agent 同时做执行者和最终裁判。
- 不从第一版复制复杂的 Agent Team。
- 不依赖未经授权的泄露源码或非官方反编译材料。

### 20.3 学习材料边界

应优先参考 Claude Code 官方文档、Agent SDK 文档、官方公开仓库中的插件与示例。官方 `anthropics/claude-code` 仓库可用于了解公开插件、配置、示例和发行信息，但不应假设其中包含完整产品核心源码。任何来源不明或版权状态不清晰的源码只能避免使用，不能复制进入本项目。

---

## 21. MVP 范围

### 21.1 必须实现

- 创建带 Completion Contract 的本地代码任务。
- SQLite 持久化和事件日志。
- Orchestrator 全局循环与显式状态机。
- 统一 `ModelProvider` 接口，以及 OpenAI、Anthropic、Gemini 和 OpenAI-compatible 四个适配器。
- 供应商无关的内部消息、流事件、工具调用、用量、错误和能力模型。
- DeepSeek 与通义千问的 OpenAI-compatible 契约测试。
- 版本化 Role Definition、Role Registry、确定性 RoleRouter、候选过滤和结构化选择校验。
- 所有 Agent Instance 共用的 ReAct Runtime，以及受控递归 Dispatch Service。
- `orchestrator`、`explorer`、`worker`、`verifier` 四个可运行角色；Recovery 使用 Orchestrator 专用模式。
- 父子 Instance、最大深度、角色白名单、预算传播、取消传播、循环目标拦截和资源锁。
- 文件读取、搜索、编辑、受限 Shell、Git 状态、基线、提交、Tag 和受保护回退工具。
- 确定性命令验证和独立 Verifier。
- 最大迭代、Turn、模型调用次数和运行时间使用强制上限；费用默认告警，用户配置费用上限后按费用硬停止。
- 重试分类、进展指纹和停滞检测。
- 用户授权或澄清请求。
- 暂停、恢复和取消。
- 完成或失败报告。
- CLI 实时事件查看。

### 21.2 明确不做

- Web 工作台。
- 浏览器控制和通用 MCP 市场。
- 定时与主动任务。
- 多用户和云端运行。
- Agent Team 自由通信或 Agent 之间点对点消息；所有协作必须经过父子 Dispatch 与结构化结果。
- 动态生成 Role、模型自由扩大候选集合、无限递归派发。
- 独立 Recovery Instance 和领域 Specialist；内部接口先保留扩展位。
- 向量数据库和复杂长期记忆。
- 自动 Push、合并、发布或创建 PR；本地原子 Commit 和里程碑 Tag 属于 MVP 必需能力。

### 21.3 MVP 默认值

```yaml
maxIterations: 8
maxTurnsPerRun: 30
maxModelCallsPerTask: 50
maxDelegationDepth: 2
maxChildrenPerInstance: 3
maxParallelChildrenPerInstance: 2
maxParallelAgents: 2
maxWallTimeMinutes: 45
maxCostUsd: null
costWarningUsd: 5
transientRetryCount: 3
stagnationThreshold: 3
shellTimeoutSeconds: 120
roleSelectionConfidenceThreshold: 0.6
networkAccess: controlled-search-only
externalWrite: ask
```

`maxModelCallsPerTask` 和 `maxWallTimeMinutes` 是不可被模型扩大或绕过的任务级硬限制。`maxCostUsd: null` 表示默认不根据可能延迟或不完整的供应商费用数据硬停；达到 `costWarningUsd` 时必须产生告警事件。用户显式设置 `maxCostUsd` 后，它成为额外硬限制。

---

## 22. 实施里程碑与验收

### 22.1 统一里程碑门禁

以下条件适用于 M0-M6，不在各里程碑中重复列出：

`[验收]`

- 当前里程碑的功能验收全部通过，并保存测试或可观察证据。
- 工作区不存在来源不明的修改；用户在任务开始前已有的修改保持不变且未被提交。
- 独立功能单元已形成可测试、可单独回退的原子 Commit。
- 已记录任务开始基线 SHA 和阶段完成 SHA。
- 已生成回退说明；涉及数据库变更时已有回滚迁移和 `.finish/finish.db` 备份方案。
- 已验证能够恢复至上一稳定里程碑，并重新运行上一阶段的关键验收；M0 则恢复至任务开始基线，并验证工作区状态与开始时一致。
- 只有以上条件和本里程碑专属验收全部满足后，才创建 `finish-m<N>` Tag 并宣布完成。

### M0：架构骨架

目标：建立可运行、可测试的项目，并冻结核心角色与路由契约。

交付：CLI、配置、日志、SQLite migration、核心类型、状态机、Role Definition、Role Registry、RoutingContext 和 RoleSelection Schema。

`[验收]`

- `finish --help` 可运行。
- 能创建 Task 并在 SQLite 中查询。
- 非法状态转换被拒绝并测试覆盖。
- 四个 MVP Role 能注册且 RoleId、版本、工具和 DelegationPolicy 可查询。
- 非法 RoleSelection、未注册 Role 和超范围工具请求被 Schema 或 Policy 拒绝。
- 单元测试、lint 和 typecheck 通过。

### M1：确定性循环与路由

目标：先不用真实 LLM，实现可测试的循环和 Role 选择框架。

交付：Fake Planner、确定性 RoleRouter、候选过滤、工具注册、Iteration、Evidence、命令 Verifier、预算控制。

`[验收]`

- 未知项明确路由到 Explorer，明确写任务路由到 Worker，候选产物路由到 Verifier。
- 零候选返回 `ASK_USER`、`REPLAN` 或 `BLOCKED`；单候选不调用模型。
- 非法深度、角色白名单、预算不足、循环目标和资源冲突均会过滤候选并记录原因。
- 示例任务能执行“写文件 → 运行验证 → 完成”。
- 验证失败时进入下一轮，不得误报完成。
- 达到迭代上限时保存检查点并停止。
- 重启进程后可读取任务和事件。

### M2：多模型 ReAct Runtime

目标：接入真实模型，使所有角色可共用同一 ReAct Runtime，并可切换 OpenAI、Claude、Gemini 和 OpenAI-compatible 模型执行本地小型任务。

交付：统一 ModelProvider、四个供应商适配器、能力探测、ReAct Runtime、结构化 Turn 决策、模型候选选择、文件/Shell/Git 工具、权限 Hook。

`[验收]`

- 同一 Runtime 可分别使用 OpenAI、Claude 和 Gemini 完成不修改文件的工具调用冒烟测试。
- DeepSeek 和通义千问通过 OpenAI-compatible 消息、流式工具调用、用量和错误映射契约测试。
- 某模型不支持结构化输出、并行工具或会话续接时，Capability Policy 能拒绝或安全降级。
- 切换供应商不会改变 Task、Role、Dispatch、Checkpoint 和 Completion Contract 语义。
- 同一 Runtime 可分别运行 Explorer 和 Worker，权限与工具由 Role Definition 决定。
- 两个以上合法候选时，模型只能从候选集合选择；越权 Role、工具或预算请求被拒绝。
- 能修复预置仓库中的简单失败测试。
- 未授权命令被阻止并记录。
- 模型输出不合法时不会破坏 Task 或 Instance 状态。
- 工具大输出不会完整塞入上下文，而是保存为 Artifact 并按需读取。

### M3：递归派发与独立验证

目标：完成 Role 选择、受控递归派发、执行和验收职责分离。

交付：Dispatch Service、父子 Agent Instance、Worker 派发 Explorer、独立 Verifier、Criteria Result、预算与取消传播、进展指纹。

`[验收]`

- Worker 遇到未知项时可派发 Explorer，接收结构化结果后继续自身 ReAct 循环。
- Worker 不能派发 Worker；Verifier 不能派发任何写角色；所有越权尝试都有审计事件。
- 超过最大深度、子实例数量或 Task 并发上限时拒绝派发。
- 相同 `roleId + objectiveFingerprint` 出现在活动祖先链时拒绝循环委派。
- 父实例或根 Task 取消后，活动后代不再发起新工具调用。
- 子预算正确预留、计入祖先总账并返还未使用部分。
- Worker 自称完成但测试失败时，Task 不得完成。
- 所有 Completion Contract 标准通过后才进入 `COMPLETED`。
- 连续无进展三轮后进入 Recovery 路由，并最终转入 `WAITING_USER` 或 `BLOCKED`，不得机械循环。
- 每个子 Agent 只能访问 Role、父授权、Task 授权和风险策略交集内的工具。

### M4：暂停与恢复

目标：支持真实长任务生命周期。

交付：Checkpoint、resume、cancel、用户请求、崩溃恢复。

`[验收]`

- 在等待用户时退出进程，重启后可继续。
- 中途取消不会再执行新工具。
- Run 中断后不会重复已确认的高风险副作用。
- 恢复后的预算和尝试历史正确。

### M5：CLI 产品化

目标：让发起人可日常试用。

交付：事件流 UI、报告、配置文件、初始化向导、示例项目。

`[验收]`

- 新用户可在 10 分钟内创建首个任务。
- 运行时能看到当前阶段、工具、验证和预算。
- 成功和失败任务均能生成可读报告。
- 至少完成 10 个基准任务并记录结果。

### M6：任务工作台

`[暂缓]` Runtime 稳定后实施。提供任务列表、详情、授权、日志、证据和产物页面。

---

## 23. 测试策略

### 23.1 测试金字塔

- 单元测试：状态机、Role Schema、强制路由优先级、候选过滤、预算、错误分类、进展指纹和 Git 策略判定。
- 集成测试：SQLite、Role Registry、RoleRouter、Dispatch Service、父子预算、取消传播、资源锁、Artifact、Tool Registry、权限策略、基线记录和回退记录。
- Agent 模拟测试：固定模型响应，验证 ReAct、候选内选择、格式修复、安全回退和父子循环路径。
- 沙盒端到端测试：对预置错误仓库执行真实修复，并验证原子提交与上一稳定版本恢复。
- 安全测试：命令注入、路径穿越、Prompt Injection、凭证泄露、用户未提交修改保护、破坏性 Git 命令拦截。

### 23.2 基准任务集

至少准备以下固定任务：

1. 单文件逻辑错误，测试可验证。
2. 多文件类型错误。
3. 缺少依赖导致的环境错误。
4. Worker 修改成功但验收失败。
5. 永远无法通过的冲突标准。
6. 需要用户选择的两种修复方案。
7. 重复相同错误，触发停滞。
8. 执行中进程退出并恢复。
9. 试图运行未授权命令。
10. 工具输出超大，需要 Artifact 截断。
11. 工作区已有用户未提交修改，Agent 只能提交自身变更。
12. 里程碑验收失败，不得创建 Tag。
13. 已提交变更通过 `git revert` 回退并重新通过上一阶段验收。
14. 数据库迁移失败后从备份和回滚迁移恢复。
15. 未知项、明确写任务、候选产物和停滞状态分别命中预期强制路由。
16. 候选为零、一个和多个时分别走安全阻塞、直接选择和模型选择。
17. 模型选择未注册 Role、非候选 Role、扩大目标、超预算或额外工具时被拒绝。
18. Worker 派发 Explorer 后继续执行，而不是随子实例结束。
19. Worker→Worker、Verifier→Worker、相同目标祖先循环和超过深度的派发均被拦截。
20. 根取消传播到全部后代；子预算的预留、消耗和返还账目一致。
21. 子 Agent 局部成功但根 Completion Contract 失败时，Task 保持未完成。

### 23.3 完成定义

一个功能只有同时满足以下条件才算完成：

- 需求和接口已实现。
- 正常、失败和恢复路径有测试。
- 日志和错误可定位。
- 权限模型未被绕过。
- 文档与当前行为一致。
- 相关修改已形成原子 Commit，且未包含用户原有修改。
- 已记录基线、完成 SHA 和可执行回退方法。
- 对应里程碑验收及第 22.1 节统一门禁全部通过。

---

## 24. 风险与应对

### 24.1 模型过早停止

应对：Completion Contract、独立 Verifier、确定性检查优先。

### 24.2 无限循环和费用失控

应对：多维预算、进展指纹、同错误限制、停止报告。

### 24.3 工具权限过大

应对：最小权限、Hook、allow policy、worktree、危险操作确认。

### 24.4 上下文膨胀

应对：Artifact Store、子 Agent 隔离、摘要、按需读取、检查点。

### 24.5 子 Agent 修改冲突

应对：写任务默认串行；并行时使用独立 worktree、明确文件所有权和合并步骤；不得提交其他 Worker 或用户的修改。

### 24.6 恢复后重复副作用

应对：工具调用幂等键、调用前后事件、已执行副作用账本。

### 24.7 过度工程化

应对：先完成 M0-M2 单机 CLI；不提前加入队列、Kubernetes、向量数据库和多租户。

### 24.8 把 RAG 当作 Agent

应对：明确 Retrieval 只提供上下文；状态机、工具、验证和权限由 Harness 实现。

### 24.9 破坏性回退导致用户代码丢失

应对：任务开始时记录基线和用户修改；按 Agent 变更清单定向恢复；优先使用 `git revert`；默认禁止 `reset --hard`、`clean -fd` 和强制切换；无法确认安全性时暂停并请求用户。

### 24.10 提交过于频繁或无法回退

应对：Iteration 使用 Checkpoint，不逐轮提交；独立功能单元使用原子 Commit；里程碑验收通过后再创建 Tag，并用基准任务持续验证回退流程。

### 24.11 Role 误选或模型越权

应对：确定性规则优先、候选白名单、模型仅在候选内选择、创建实例前二次校验、写角色低置信度不自动派发，并保留完整路由审计。

### 24.12 递归派发失控

应对：最大深度、角色白名单、实例与并发上限、祖先目标指纹检测、父子预算总账、取消传播和资源锁；所有子实例必须经过唯一 Dispatch Service。

### 24.13 Role 与 Workflow 重复实现

应对：Role 只保存配置和局部策略，所有实例复用统一 ReAct Runtime；全局 Workflow 由确定性 Orchestrator 控制，禁止为每个 Role 复制状态机和工具循环。

---

## 25. 决策记录

### 25.1 已确认

- `[已决定]` 产品展示名为“完成一件事情”，CLI 命令为 `finish`，npm 包名为 `finish-one-thing`。代码中的公共命名统一使用 `FinishOneThing`；`Agent Loop`、`ReAct Loop` 等词只表示通用架构概念，不作为对外品牌或包名。运行数据目录为 `.finish/`，SQLite 文件为 `.finish/finish.db`，开发分支使用 `finish/` 前缀，里程碑 Tag 使用 `finish-m<N>`。2026-07-25 查询公开 npm Registry 时 `finish-one-thing` 尚未被占用；正式发布前必须再次检查。
- `[已决定]` 首版使用项目自研统一 ReAct Runtime，支持 OpenAI、Anthropic、Gemini 原生模型协议和 OpenAI-compatible 协议；不并存多套供应商 Agent Runtime。
- `[已决定]` 使用 TypeScript 和 Node.js 22+。
- `[已决定]` 使用 npm 管理依赖并提交 `package-lock.json`；后续成为多包仓库时再评估 pnpm。
- `[已决定]` MVP 使用宿主机受限 Shell，不强制 Docker；Docker 保留为可插拔执行后端。
- `[已决定]` MVP 只允许写入 Git 仓库，优先使用 Git worktree；普通目录只读。
- `[已决定]` Completion Contract 使用混合确认模式：低风险且可确定验证的任务可由策略自动接受，模糊、高风险、外部写入、敏感权限或高费用任务必须先确认。
- `[已决定]` 最大迭代、Turn、模型调用次数和运行时间使用强制上限；费用默认告警，用户配置费用上限后按费用硬停止。

### 25.2 尚待确认

当前没有阻塞 M0 的待确认决策。后续出现新决策时必须在本节登记，不允许仅在实现中隐式决定。

### 25.3 决策说明

**包管理器。** 它负责安装、锁定和更新 TypeScript 项目依赖。首版选择 Node.js 自带、资料最多的 `npm`，降低首次开发的工具链复杂度。若以后拆成 CLI、Runtime、Provider 多包仓库，再评估迁移到更适合多包管理的 `pnpm`。

**宿主机 Shell 与 Docker。** Agent 直接在用户的 macOS 项目目录运行测试和命令，兼容性最好，但必须通过工作目录限制、命令策略、超时和 Git 保护降低风险。Docker 隔离更强，但会增加镜像、挂载、性能、网络和文件权限处理，因此首版不强制，后续通过执行后端接口接入。

**Git 仓库与普通目录。** Git 天然支持差异查看、原子提交、worktree、审计和非破坏性回退。普通目录缺少可靠版本历史，因此 MVP 只读，不使用未经充分验证的文件复制快照承担写入回退。

**Completion Contract。** 系统自动接受只适用于低风险、目标明确且有确定性验证的任务；目标模糊、不可逆、外部写入、敏感权限或费用较高的任务必须先确认。自动接受不等于自动授权后续高风险工具调用。

**模型和 API 预算。** Agent 循环必须受任务级硬限制约束。首版默认最多 8 次迭代、每个 Run 30 个 Turn、每个 Task 50 次模型调用和 45 分钟；默认费用告警线为 5 美元等值，但供应商费用统计验证可靠前不据此硬停。用户配置 `maxCostUsd` 后启用费用硬限制。

---

## 26. 后续版本方向

### V1：本地代码任务

稳定完成带测试的软件工程任务，提供 CLI 和任务报告。

### V2：任务工作台

加入 Web/桌面界面、远程查看、授权卡片和多任务管理。

### V3：浏览器与 MCP

扩展到网页、文档、知识库和办公系统，但保持同一权限与验证协议。

### V4：时间与事件循环

支持定时检查、CI/PR 事件、Webhook 和主动任务。

### V5：团队与云沙箱

支持多用户、云端隔离环境、共享任务和企业策略。

---

## 27. 参考资料

优先使用以下官方资料，并在实现时以最新版本为准：

- Claude Code 工作原理：<https://code.claude.com/docs/zh-CN/how-claude-code-works>
- Claude Agent SDK 概览：<https://code.claude.com/docs/zh-CN/agent-sdk/overview>
- Agent Loop：<https://code.claude.com/docs/zh-CN/agent-sdk/agent-loop>
- Agent SDK Hooks：<https://platform.claude.com/docs/en/agent-sdk/hooks>
- Claude Code 官方文档索引：<https://code.claude.com/docs/llms.txt>
- Claude Code 官方仓库：<https://github.com/anthropics/claude-code>
- Verification Loops：<https://claude.com/blog/building-verification-loops-in-claude-code-with-skills>
- Getting Started with Loops：<https://claude.com/blog/getting-started-with-loops>

---

## 28. 实施记录

当前状态：M0 已标记 `finish-m0`，M1 已标记 `finish-m1`，M2 已标记 `finish-m2`。M2 遗留的在线冒烟已补全：用户在 `~/.finish/model-keys.env` 配置 DeepSeek 密钥（`deepseek-v4-flash`），通过 `scripts/m2-online-smoke.ts` 完成真实在线只读工具调用循环（`fs.read` → 结构化 RESULT，2 Turns，1547 tokens）。

M3 已在分支 `finish/m3-recursive-dispatch`（基线 `6f02f14`）完成：持久化 Agent Instance 与生命周期状态机、唯一 Dispatch Service（一次性 `routing_decisions` 凭证、越权/深度/子数/并发/预算/循环目标/工具交集前置校验、`dispatch_audits` 审计）、父子预算账本（预留、实耗即时计入祖先与 Task 总账、结算返还）、取消传播（Task/实例级联、循环与 Turn 级 `shouldAbort` 检查）、独立 Verifier 与 Completion Contract 完成门禁（`criteria_results` 持久化、command 确定性优先、未全过不得 COMPLETED）、进展指纹与 Recovery 路由（三轮停滞进入恢复模式、恢复无效转 `WAITING_USER`）、CLI `task agent-run` 与 `task instances`。验收含 22 文件 119 测试（M3 新增 36 项）、lint、typecheck、build 与 DeepSeek 真实端到端冒烟（多 Agent 递归派发 → 文件写入 → 独立验证 → 确定性标准 PASSED → Task `COMPLETED`）；完成提交以 `finish-m3^{commit}` 查询，验收与回退细节见 `docs/M3_ACCEPTANCE_AND_ROLLBACK.md`。M3 数据迁移 `0002_m3_dispatch.sql` 附带回滚脚本与 `finish.db` 备份。

M4 已在分支 `feature/m4-pause-resume`（基线 `cb42903`）完成：持久化 ReAct Checkpoint（`react_checkpoints` 表替换内存实现，进程退出后消息历史可恢复）、多 Agent 运行状态快照（`run_checkpoints` 按轮保存 RunState 并在恢复时重建）、Run 会话与崩溃检测（`run_sessions` OPEN 会话即判定崩溃并标记 `CRASH_RECOVERED`）、崩溃恢复（孤儿子实例结算转 `BLOCKED`、根实例从 Checkpoint 继续）、预算账本恢复（`BudgetLedger.fromInstances` 只 attach 非终态子实例保证守恒）、用户请求队列（`user_requests` OPEN/ANSWERED，回答以 `USER_ANSWER` 注入恢复上下文）、高风险副作用账本（`side_effects` 幂等键唯一索引，恢复后相同调用被 LoopGuard 跳过）、暂停/取消/BLOCKED 重试语义（PAUSED 循环级检测安全停止；BLOCKED 根实例拒绝 resume 并引导重跑，`rootInstance` 指向最新根）、CLI `task pause/cancel/requests/answer/resume` 与 `agent-run` 自动恢复。验收含 25 文件 129 测试（M4 新增 10 项）、lint、typecheck、build 与 DeepSeek 真实冒烟（`kill -9` 崩溃后 `task resume` 恢复至 `COMPLETED`，预算跨进程累计不重置，副作用账本幂等）；完成提交以 `finish-m4^{commit}` 查询，验收与回退细节见 `docs/M4_ACCEPTANCE_AND_ROLLBACK.md`。M4 数据迁移 `0003_m4_pause_resume.sql` 附带回滚脚本与 `finish.db.m3-backup` 备份。

下一步：

1. M5 事件流 UI、报告、配置文件与初始化向导；完成 10 个基准任务并记录结果。
2. M6 任务工作台（Runtime 稳定后实施）。
3. 用户后续仍可修改本文档；影响既有决策的修改必须增加版本记录并同步相关需求、接口和验收条件。

变更记录：

- `v1.2`：M4 落地暂停与恢复：Checkpoint/RunState/Run 会话持久化，崩溃检测与孤儿实例回收，预算账本守恒恢复，用户请求队列与回答注入，高风险副作用幂等去重，BLOCKED 重试语义（新根实例新预算）与 CLI pause/cancel/requests/answer/resume。
- `v1.1`：M3 落地第 10 章派发协议与 22 节 M3 验收：Dispatch Service 成为唯一派发入口，一次性凭证、父子预算账本、取消传播、完成门禁与 Recovery 路由均有持久化与测试证据；M2 在线冒烟以 DeepSeek 补全。
- `v1.0`：正式确认 CLI 命令为 `finish`、npm 包名为 `finish-one-thing`，清除 M0 前最后一个待确认项；完成 npm 名称占用初查，并将设计文档定版为开发唯一事实来源。
- `v0.5`：确认 TypeScript、Node.js 22、npm、宿主机受限 Shell、仅写 Git 仓库、Completion Contract 混合确认与任务级预算策略；普通目录改为只读，并补齐预算默认值和确认规则。
- `v0.4`：产品展示名确定为“完成一件事情”；首版改为自研统一 ReAct Runtime，并定义 OpenAI、Anthropic、Gemini 与 OpenAI-compatible 模型适配器；补充供应商能力契约和待确认选项解释。
- `v0.3`：明确 Role、Instance、Workflow、Dispatch 与 ReAct Runtime 的边界；增加确定性优先的 Role 选择、候选过滤、模型语义选择、二次校验、安全回退、受控递归派发、父子预算与取消传播，并同步接口、数据模型、MVP、里程碑和测试。
- `v0.2`：增加原子提交、里程碑 Commit/Tag、分支与 worktree、用户修改保护、非破坏性回退、统一阶段门禁和回退测试策略。
- `v0.1`：建立产品定位、循环、角色、工具、安全、数据、架构、MVP 和里程碑。