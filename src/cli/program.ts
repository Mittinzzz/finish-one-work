import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { Command } from "commander";
import { RunnableRoleIdSchema } from "../agent/roles/types.js";
import { createAppContext } from "../app/context.js";
import { loadConfig } from "../config/config.js";
import type { MultiAgentRuntime } from "../runtime/react/multi-agent-runtime.js";
import { ModelProviderIdSchema } from "../runtime/model/types.js";
import { FinishError } from "../shared/errors.js";
import { runInteractive } from "./interactive.js";

interface GlobalOptions {
  dataDir?: string;
  database?: string;
  logLevel: "fatal" | "error" | "warn" | "info" | "debug" | "trace" | "silent";
}

async function withContext<T>(
  command: Command,
  workspacePath: string,
  operation: (context: ReturnType<typeof createAppContext>) => T | Promise<T>,
): Promise<T> {
  const options = command.optsWithGlobals<GlobalOptions>();
  const config = loadConfig({
    workspacePath,
    ...(options.dataDir ? { dataDirectory: options.dataDir } : {}),
    ...(options.database ? { databasePath: options.database } : {}),
    logLevel: options.logLevel,
  });
  const context = createAppContext(config);
  try {
    return await operation(context);
  } finally {
    context.close();
  }
}

function printJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

/** 按 Run outcome 收尾 Task 状态（agent-run 与 resume 共用）。 */
function finalizeTaskFromOutcome(
  context: ReturnType<typeof createAppContext>,
  taskId: string,
  outcome: Awaited<ReturnType<MultiAgentRuntime["run"]>>,
): string {
  let status = context.tasks.get(taskId).status;
  const criteria = context.dispatch.latestCriteriaResults(taskId);
  const allPassed =
    outcome.completion?.passed === true ||
    (criteria.length > 0 && criteria.every((item) => item.status === "PASSED"));
  if (allPassed) {
    if (status !== "VERIFYING") {
      context.tasks.transition(taskId, "VERIFYING");
    }
    status = context.tasks.transition(taskId, "COMPLETED").status;
  } else if (outcome.finalEvent.type === "ASK_USER") {
    status = context.tasks.transition(taskId, "WAITING_USER").status;
  } else if (outcome.finalEvent.type === "STOPPED") {
    const target = outcome.finalEvent.status === "FAILED" ? "FAILED" : "BLOCKED";
    status = context.tasks.transition(taskId, target).status;
  } else {
    status = context.tasks.transition(taskId, "WAITING_USER").status;
  }
  return status;
}

export function createProgram(): Command {
  const program = new Command();
  program
    .name("finish")
    .description("完成一件事情：可验证、可恢复的本地任务 Agent")
    .version("0.1.0")
    .option("--data-dir <path>", "运行数据目录，默认 <workspace>/.finish")
    .option("--database <path>", "SQLite 数据库路径")
    .option("--log-level <level>", "日志级别", "info")
    .action((_options: GlobalOptions, command: Command) => {
      const options = command.opts<GlobalOptions>();
      return runInteractive({
        workspacePath: process.cwd(),
        ...(options.dataDir ? { dataDirectory: options.dataDir } : {}),
        ...(options.database ? { databasePath: options.database } : {}),
        logLevel: options.logLevel,
      });
    });

  program
    .command("chat")
    .description("进入连续对话的交互式终端")
    .argument("[workspace]", "工作目录", process.cwd())
    .option("--provider <id>", "openai | anthropic | gemini | openai-compatible")
    .option("--model <model>", "模型名称")
    .action(
      (
        workspace: string,
        options: { provider?: string; model?: string },
        command: Command,
      ) => {
        const globals = command.optsWithGlobals<GlobalOptions>();
        return runInteractive({
          workspacePath: workspace,
          ...(globals.dataDir ? { dataDirectory: globals.dataDir } : {}),
          ...(globals.database ? { databasePath: globals.database } : {}),
          logLevel: globals.logLevel,
          ...(options.provider
            ? { providerId: ModelProviderIdSchema.parse(options.provider) }
            : {}),
          ...(options.model ? { model: options.model } : {}),
        });
      },
    );

  program
    .command("init")
    .description("在工作目录初始化 .finish 数据库")
    .argument("[workspace]", "工作目录", process.cwd())
    .action((workspace: string, _options: unknown, command: Command) => {
      const workspacePath = resolve(workspace);
      return withContext(command, workspacePath, (context) => {
        printJson({
          status: "initialized",
          workspacePath: context.config.workspacePath,
          databasePath: context.config.databasePath,
          registeredRoles: context.roles.list().map((role) => role.id),
          registeredTools: context.tools.list().map((tool) => tool.name),
          registeredProviders: context.providers.list().map((provider) => provider.id),
        });
      });
    });

  const task = program.command("task").description("创建、运行与查询任务");

  task
    .command("create")
    .description("创建带 Completion Contract 的本地代码任务")
    .requiredOption("--title <title>", "任务标题")
    .requiredOption("--objective <objective>", "任务目标")
    .requiredOption("--verify-command <command>", "成功时退出码为 0 的验证命令")
    .option("--workspace <path>", "工作目录", process.cwd())
    .option("--constraint <value...>", "任务限制", [])
    .action(
      (
        options: {
          title: string;
          objective: string;
          verifyCommand: string;
          workspace: string;
          constraint: string[];
        },
        command: Command,
      ) => {
        const workspacePath = resolve(options.workspace);
        return withContext(command, workspacePath, (context) => {
          const created = context.tasks.create({
            title: options.title,
            objective: options.objective,
            workspacePath,
            completionContract: {
              objective: options.objective,
              successCriteria: [
                {
                  id: "criterion-1",
                  description: `验证命令成功：${options.verifyCommand}`,
                  verification: {
                    type: "command",
                    command: options.verifyCommand,
                    expectedExitCode: 0,
                  },
                },
              ],
              constraints: options.constraint,
              acceptanceSource: "USER",
            },
          });
          printJson(created);
        });
      },
    );

  task
    .command("run")
    .description("用 M1 Fake Planner 执行确定性循环")
    .argument("<task-id>", "任务 ID")
    .option("--workspace <path>", "工作目录", process.cwd())
    .option("--write-file <path>", "首轮写入的工作区相对路径")
    .option("--content <text>", "写入文件的 UTF-8 内容")
    .action(
      (
        taskId: string,
        options: { workspace: string; writeFile?: string; content?: string },
        command: Command,
      ) => {
        if ((options.writeFile && options.content === undefined) || (!options.writeFile && options.content !== undefined)) {
          throw new FinishError(
            "--write-file 和 --content 必须同时提供",
            "INVALID_RUN_INPUT",
          );
        }
        const workspacePath = resolve(options.workspace);
        return withContext(command, workspacePath, async (context) => {
          const result = await context.orchestrator.run({
            taskId,
            ...(options.writeFile && options.content !== undefined
              ? { action: { path: options.writeFile, content: options.content } }
              : {}),
          });
          printJson(result);
        });
      },
    );

  task
    .command("agent-run")
    .description("用 M3 多 Agent 递归派发执行任务，完成后按 Completion Contract 验收")
    .argument("<task-id>", "任务 ID")
    .requiredOption("--provider <id>", "openai | anthropic | gemini | openai-compatible")
    .requiredOption("--model <model>", "模型名称")
    .option("--workspace <path>", "工作目录", process.cwd())
    .option("--allow-write", "允许本地写风险工具", false)
    .option("--allow-tool <name...>", "授予任务的最小工具集合", [])
    .option("--max-turns <count>", "最大 ReAct Turns", "30")
    .option("--max-model-calls <count>", "最大模型调用数", "50")
    .option("--max-wall-time-minutes <count>", "最大运行分钟数", "45")
    .action(
      (
        taskId: string,
        options: {
          provider: string;
          model: string;
          workspace: string;
          allowWrite: boolean;
          allowTool: string[];
          maxTurns: string;
          maxModelCalls: string;
          maxWallTimeMinutes: string;
        },
        command: Command,
      ) => {
        const workspacePath = resolve(options.workspace);
        return withContext(command, workspacePath, async (context) => {
          let task = context.tasks.get(taskId);
          if (["COMPLETED", "FAILED", "CANCELLED"].includes(task.status)) {
            throw new FinishError(
              `Task 状态为 ${task.status}，不能再次运行`,
              "INVALID_TASK_STATUS",
            );
          }
          if (task.status === "DRAFT") {
            task = context.tasks.transition(task.id, "READY");
          }
          if (["READY", "BLOCKED", "VERIFYING"].includes(task.status)) {
            task = context.tasks.transition(task.id, "RUNNING");
          }
          const existingRoot = context.dispatch.rootInstance(task.id);
          const resumable =
            existingRoot !== null &&
            ["CREATED", "RUNNING", "WAITING_CHILD", "WAITING_USER"].includes(
              existingRoot.status,
            );
          if (["WAITING_USER", "PAUSED", "BLOCKED"].includes(task.status)) {
            task = context.tasks.transition(task.id, "RUNNING");
          }
          const defaultTools = [
            "fs.list",
            "fs.read",
            "fs.search",
            "fs.edit",
            "shell.run",
            "shell.test",
            "shell.readonly",
            "git.status",
            "git.diff",
            "web.search",
            "web.fetch",
          ];
          const allowedTools = options.allowTool.length > 0
            ? options.allowTool
            : defaultTools;
          for (const toolName of allowedTools) {
            context.tools.get(toolName);
          }
          const maxTurns = Number.parseInt(options.maxTurns, 10);
          const maxModelCalls = Number.parseInt(options.maxModelCalls, 10);
          const maxWallTimeMinutes = Number.parseInt(options.maxWallTimeMinutes, 10);
          if (
            !Number.isInteger(maxTurns) ||
            maxTurns <= 0 ||
            !Number.isInteger(maxModelCalls) ||
            maxModelCalls <= 0 ||
            !Number.isInteger(maxWallTimeMinutes) ||
            maxWallTimeMinutes <= 0
          ) {
            throw new FinishError(
              "--max-turns、--max-model-calls 和 --max-wall-time-minutes 必须是正整数",
              "INVALID_RUN_INPUT",
            );
          }
          const outcome = resumable
            ? await context.multiAgentRuntime.resume({
                taskId: task.id,
                objective: task.objective,
                workspacePath: task.workspacePath,
                providerId: ModelProviderIdSchema.parse(options.provider),
                model: options.model,
                allowedTools,
                allowWrite: options.allowWrite,
                maxTurns,
                maxModelCalls,
                maxWallTimeMinutes,
                completionContract: task.completionContract,
                verifyCriteria: (contract) =>
                  context.verifier.verify(
                    { ...task, completionContract: contract },
                    "agent-run",
                  ),
              })
            : await context.multiAgentRuntime.run({
                taskId: task.id,
                objective: task.objective,
                workspacePath: task.workspacePath,
                providerId: ModelProviderIdSchema.parse(options.provider),
                model: options.model,
                allowedTools,
                allowWrite: options.allowWrite,
                maxTurns,
                maxModelCalls,
                maxWallTimeMinutes,
                completionContract: task.completionContract,
                verifyCriteria: (contract) =>
                  context.verifier.verify(
                    { ...task, completionContract: contract },
                    "agent-run",
                  ),
              });
          const finalStatus = finalizeTaskFromOutcome(context, task.id, outcome);
          printJson({
            task: { id: task.id, status: finalStatus },
            resumed: resumable,
            outcome: {
              roleId: outcome.agent.roleId,
              finalType: outcome.finalEvent.type,
              summary: outcome.summary,
            },
            completion: outcome.completion ?? null,
            criteriaResults: context.dispatch.latestCriteriaResults(task.id),
            instances: context.dispatch.listTaskInstances(task.id).map((instance) => ({
              id: instance.id,
              roleId: instance.roleId,
              parentInstanceId: instance.parentInstanceId,
              depth: instance.depth,
              status: instance.status,
              objective: instance.objective,
              budgetReserved: instance.budgetReserved,
              budgetUsed: instance.budgetUsed,
            })),
            budgetUsage: context.dispatch.taskUsage(task.id),
            audits: context.dispatch.listAudits(task.id),
          });
        });
      },
    );

  task
    .command("list")
    .description("列出当前数据库中的任务")
    .option("--workspace <path>", "工作目录", process.cwd())
    .action((options: { workspace: string }, command: Command) =>
      withContext(command, resolve(options.workspace), (context) => printJson(context.tasks.list())),
    );

  task
    .command("show")
    .description("按 ID 查询任务")
    .argument("<task-id>", "任务 ID")
    .option("--workspace <path>", "工作目录", process.cwd())
    .action((taskId: string, options: { workspace: string }, command: Command) =>
      withContext(command, resolve(options.workspace), (context) =>
        printJson(context.tasks.get(taskId)),
      ),
    );

  task
    .command("pause")
    .description("请求暂停运行中的任务：运行循环在下一轮安全停止并保存 Checkpoint")
    .argument("<task-id>", "任务 ID")
    .option("--workspace <path>", "工作目录", process.cwd())
    .action((taskId: string, options: { workspace: string }, command: Command) =>
      withContext(command, resolve(options.workspace), (context) => {
        const task = context.tasks.get(taskId);
        if (["COMPLETED", "FAILED", "CANCELLED"].includes(task.status)) {
          throw new FinishError(
            `Task 状态为 ${task.status}，无需暂停`,
            "INVALID_TASK_STATUS",
          );
        }
        const paused = context.tasks.transition(taskId, "PAUSED");
        printJson({
          task: { id: paused.id, status: paused.status },
          hint: "运行中的进程将在下一轮检测到 PAUSED 并安全停止；用 task resume 继续。",
        });
      }),
    );

  task
    .command("cancel")
    .description("取消任务：级联取消全部活动 Agent 实例，不再执行新的模型或工具调用")
    .argument("<task-id>", "任务 ID")
    .option("--workspace <path>", "工作目录", process.cwd())
    .action((taskId: string, options: { workspace: string }, command: Command) =>
      withContext(command, resolve(options.workspace), (context) => {
        const task = context.tasks.get(taskId);
        if (["COMPLETED", "FAILED", "CANCELLED"].includes(task.status)) {
          throw new FinishError(
            `Task 状态为 ${task.status}，不能取消`,
            "INVALID_TASK_STATUS",
          );
        }
        const cancelled = context.tasks.transition(taskId, "CANCELLED");
        const instances = context.dispatch.cancelTask(taskId);
        printJson({
          task: { id: cancelled.id, status: cancelled.status },
          cancelledInstances: instances.length,
          hint: "运行中的进程将在下一轮检测到取消并停止，不会执行新工具。",
        });
      }),
    );

  task
    .command("requests")
    .description("查询任务的用户请求队列、Run 会话与副作用账本")
    .argument("<task-id>", "任务 ID")
    .option("--workspace <path>", "工作目录", process.cwd())
    .action((taskId: string, options: { workspace: string }, command: Command) =>
      withContext(command, resolve(options.workspace), (context) => {
        context.tasks.get(taskId);
        printJson({
          userRequests: context.resume.listUserRequests(taskId),
          runSessions: context.resume.listRunSessions(taskId),
          sideEffects: context.sideEffects.listTaskEffects(taskId),
        });
      }),
    );

  task
    .command("answer")
    .description("回答等待用户的问题（OPEN 用户请求），随后可用 task resume 继续运行")
    .argument("<task-id>", "任务 ID")
    .requiredOption("--answer <text>", "回答内容")
    .option("--workspace <path>", "工作目录", process.cwd())
    .action(
      (taskId: string, options: { answer: string; workspace: string }, command: Command) =>
        withContext(command, resolve(options.workspace), (context) => {
          context.tasks.get(taskId);
          const request = context.resume.latestOpenUserRequest(taskId);
          if (!request) {
            throw new FinishError(
              `Task ${taskId} 没有 OPEN 状态的用户请求`,
              "NO_OPEN_USER_REQUEST",
            );
          }
          const answered = context.resume.answerUserRequest(request.id, options.answer);
          printJson({
            requestId: answered.id,
            question: answered.question,
            answer: answered.answer,
            status: answered.status,
            hint: "用 task resume 恢复运行，回答将注入 Agent 上下文。",
          });
        }),
    );

  task
    .command("resume")
    .description("从 Checkpoint 恢复等待用户/暂停/中断的任务，可携带用户回答")
    .argument("<task-id>", "任务 ID")
    .requiredOption("--provider <id>", "openai | anthropic | gemini | openai-compatible")
    .requiredOption("--model <model>", "模型名称")
    .option("--workspace <path>", "工作目录", process.cwd())
    .option("--answer <text>", "顺带回答 OPEN 用户请求")
    .option("--allow-write", "允许本地写风险工具", false)
    .option("--allow-tool <name...>", "授予任务的最小工具集合", [])
    .option("--max-turns <count>", "最大 ReAct Turns", "30")
    .option("--max-model-calls <count>", "最大模型调用数", "50")
    .option("--max-wall-time-minutes <count>", "最大运行分钟数", "45")
    .action(
      (
        taskId: string,
        options: {
          provider: string;
          model: string;
          workspace: string;
          answer?: string;
          allowWrite: boolean;
          allowTool: string[];
          maxTurns: string;
          maxModelCalls: string;
          maxWallTimeMinutes: string;
        },
        command: Command,
      ) => {
        const workspacePath = resolve(options.workspace);
        return withContext(command, workspacePath, async (context) => {
          let task = context.tasks.get(taskId);
          if (["COMPLETED", "FAILED", "CANCELLED"].includes(task.status)) {
            throw new FinishError(
              `Task 状态为 ${task.status}，无需恢复`,
              "INVALID_TASK_STATUS",
            );
          }
          const root = context.dispatch.rootInstance(taskId);
          if (!root) {
            throw new FinishError(
              `Task ${taskId} 没有根实例，无法恢复；请先运行 task agent-run`,
              "RESUME_NO_ROOT_INSTANCE",
            );
          }
          if (["WAITING_USER", "PAUSED", "BLOCKED"].includes(task.status)) {
            task = context.tasks.transition(task.id, "RUNNING");
          }
          const defaultTools = [
            "fs.list",
            "fs.read",
            "fs.search",
            "fs.edit",
            "shell.run",
            "shell.test",
            "shell.readonly",
            "git.status",
            "git.diff",
            "web.search",
            "web.fetch",
          ];
          const allowedTools = options.allowTool.length > 0
            ? options.allowTool
            : defaultTools;
          const maxTurns = Number.parseInt(options.maxTurns, 10);
          const maxModelCalls = Number.parseInt(options.maxModelCalls, 10);
          const maxWallTimeMinutes = Number.parseInt(options.maxWallTimeMinutes, 10);
          if (
            !Number.isInteger(maxTurns) ||
            maxTurns <= 0 ||
            !Number.isInteger(maxModelCalls) ||
            maxModelCalls <= 0 ||
            !Number.isInteger(maxWallTimeMinutes) ||
            maxWallTimeMinutes <= 0
          ) {
            throw new FinishError(
              "--max-turns、--max-model-calls 和 --max-wall-time-minutes 必须是正整数",
              "INVALID_RUN_INPUT",
            );
          }
          const openRequest = context.resume.latestOpenUserRequest(taskId);
          const userAnswer =
            options.answer ?? (openRequest && openRequest.answer ? openRequest.answer : undefined);
          const outcome = await context.multiAgentRuntime.resume({
            taskId: task.id,
            objective: task.objective,
            workspacePath: task.workspacePath,
            providerId: ModelProviderIdSchema.parse(options.provider),
            model: options.model,
            allowedTools,
            allowWrite: options.allowWrite,
            maxTurns,
            maxModelCalls,
            maxWallTimeMinutes,
            completionContract: task.completionContract,
            verifyCriteria: (contract) =>
              context.verifier.verify(
                { ...task, completionContract: contract },
                "agent-run",
              ),
            ...(userAnswer !== undefined ? { userAnswer } : {}),
          });
          const finalStatus = finalizeTaskFromOutcome(context, task.id, outcome);
          printJson({
            task: { id: task.id, status: finalStatus },
            outcome: {
              roleId: outcome.agent.roleId,
              finalType: outcome.finalEvent.type,
              summary: outcome.summary,
            },
            completion: outcome.completion ?? null,
            criteriaResults: context.dispatch.latestCriteriaResults(task.id),
            userRequests: context.resume.listUserRequests(task.id),
            budgetUsage: context.dispatch.taskUsage(task.id),
            audits: context.dispatch.listAudits(task.id).slice(-10),
          });
        });
      },
    );

  task
    .command("instances")
    .description("查询 Task 的持久化 Agent Instance 与预算账目")
    .argument("<task-id>", "任务 ID")
    .option("--workspace <path>", "工作目录", process.cwd())
    .action((taskId: string, options: { workspace: string }, command: Command) =>
      withContext(command, resolve(options.workspace), (context) =>
        printJson({
          instances: context.dispatch.listTaskInstances(taskId),
          criteriaResults: context.dispatch.latestCriteriaResults(taskId),
          audits: context.dispatch.listAudits(taskId),
          budgetUsage: context.dispatch.taskUsage(taskId),
        }),
      ),
    );

  task
    .command("events")
    .description("查询 Task 追加式审计事件")
    .argument("<task-id>", "任务 ID")
    .option("--workspace <path>", "工作目录", process.cwd())
    .action((taskId: string, options: { workspace: string }, command: Command) =>
      withContext(command, resolve(options.workspace), (context) =>
        printJson(context.tasks.events(taskId)),
      ),
    );

  task
    .command("iterations")
    .description("查询 Task 的持久化 Iteration")
    .argument("<task-id>", "任务 ID")
    .option("--workspace <path>", "工作目录", process.cwd())
    .action((taskId: string, options: { workspace: string }, command: Command) =>
      withContext(command, resolve(options.workspace), (context) =>
        printJson(context.runtime.listIterations(taskId)),
      ),
    );

  task
    .command("evidence")
    .description("查询 Task 的持久化 Evidence")
    .argument("<task-id>", "任务 ID")
    .option("--workspace <path>", "工作目录", process.cwd())
    .action((taskId: string, options: { workspace: string }, command: Command) =>
      withContext(command, resolve(options.workspace), (context) =>
        printJson(context.runtime.listEvidence(taskId)),
      ),
    );

  program
    .command("providers")
    .description("查询已注册 ModelProvider 与本地能力画像，不发起模型请求")
    .option("--provider <id>", "仅查询指定 Provider")
    .option("--model <model>", "能力探测使用的模型名")
    .action(
      (options: { provider?: string; model?: string }, command: Command) =>
        withContext(command, process.cwd(), async (context) => {
          const defaults = {
            openai: "gpt-5-mini",
            anthropic: "claude-sonnet-4-6",
            gemini: "gemini-2.5-flash",
            "openai-compatible": "deepseek-chat",
          } as const;
          const providers = options.provider
            ? [context.providers.get(ModelProviderIdSchema.parse(options.provider))]
            : context.providers.list();
          const result = await Promise.all(
            providers.map(async (provider) => {
              const model = options.model ?? defaults[provider.id];
              return {
                id: provider.id,
                model,
                capabilities: await provider.capabilities(model),
              };
            }),
          );
          printJson(result);
        }),
    );

  const react = program.command("react").description("运行供应商无关的 M2 ReAct Agent Instance");

  react
    .command("run")
    .description("针对已有 Task 运行一个 Role Instance，并逐行输出 AgentEvent")
    .argument("<task-id>", "已有 Task ID")
    .requiredOption("--provider <id>", "openai | anthropic | gemini | openai-compatible")
    .requiredOption("--model <model>", "模型名称")
    .requiredOption("--role <role>", "orchestrator | explorer | worker | verifier")
    .option("--workspace <path>", "工作目录", process.cwd())
    .option("--allow-tool <name...>", "授予当前实例的最小工具集合", [])
    .option("--allow-write", "允许本地写风险工具", false)
    .option("--max-turns <count>", "最大 ReAct Turns", "8")
    .option("--max-model-calls <count>", "最大模型调用数", "10")
    .action(
      (
        taskId: string,
        options: {
          provider: string;
          model: string;
          role: string;
          workspace: string;
          allowTool: string[];
          allowWrite: boolean;
          maxTurns: string;
          maxModelCalls: string;
        },
        command: Command,
      ) => {
        const workspacePath = resolve(options.workspace);
        return withContext(command, workspacePath, async (context) => {
          const taskRecord = context.tasks.get(taskId);
          const roleId = RunnableRoleIdSchema.parse(options.role);
          const role = context.roles.get(roleId);
          for (const toolName of options.allowTool) {
            context.tools.get(toolName);
            if (!role.tools.includes(toolName)) {
              throw new FinishError(
                `${roleId} Role 不允许工具 ${toolName}`,
                "INVALID_TOOL_GRANT",
              );
            }
          }
          const maxTurns = Number.parseInt(options.maxTurns, 10);
          const maxModelCalls = Number.parseInt(options.maxModelCalls, 10);
          if (!Number.isInteger(maxTurns) || maxTurns <= 0) {
            throw new FinishError("--max-turns 必须是正整数", "INVALID_RUN_INPUT");
          }
          if (!Number.isInteger(maxModelCalls) || maxModelCalls <= 0) {
            throw new FinishError("--max-model-calls 必须是正整数", "INVALID_RUN_INPUT");
          }
          for await (const event of context.reactRuntime.run({
            taskId,
            instanceId: randomUUID(),
            iterationId: randomUUID(),
            roleId,
            objective: taskRecord.objective,
            workspacePath: taskRecord.workspacePath,
            providerId: ModelProviderIdSchema.parse(options.provider),
            model: options.model,
            allowedTools: options.allowTool,
            allowedRiskLevels: options.allowWrite
              ? ["read", "write", "external"]
              : ["read", "external"],
            maxTurns: Math.min(maxTurns, role.runtime.maxTurns),
            maxToolCalls: role.runtime.maxToolCalls,
            maxModelCalls,
            messages: [],
          })) {
            process.stdout.write(`${JSON.stringify(event)}\n`);
          }
        });
      },
    );

  program
    .command("roles")
    .description("查询已注册的 MVP Agent Role")
    .action((_options: unknown, command: Command) =>
      withContext(command, process.cwd(), (context) => printJson(context.roles.list())),
    );

  program
    .command("tools")
    .description("查询已注册的 M1/M2 工具与模型可调用性")
    .action((_options: unknown, command: Command) =>
      withContext(command, process.cwd(), (context) =>
        printJson(
          context.tools.list().map((tool) => ({
            name: tool.name,
            description: tool.description,
            riskLevel: tool.riskLevel,
            modelCallable: tool.modelCallable !== false,
          })),
        ),
      ),
    );

  program.configureOutput({
    outputError: (message, write) => write(`错误：${message}`),
  });

  return program;
}

export function formatCliError(error: unknown): string {
  if (error instanceof FinishError) {
    return `${error.code}: ${error.message}`;
  }
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}