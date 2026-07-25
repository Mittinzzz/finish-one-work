import { resolve } from "node:path";
import { Command } from "commander";
import { createAppContext } from "../app/context.js";
import { loadConfig } from "../config/config.js";
import { requireGitWorkspace } from "../policy/workspace-policy.js";
import { FinishError } from "../shared/errors.js";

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

export function createProgram(): Command {
  const program = new Command();
  program
    .name("finish")
    .description("完成一件事情：可验证、可恢复的本地任务 Agent")
    .version("0.1.0")
    .option("--data-dir <path>", "运行数据目录，默认 <workspace>/.finish")
    .option("--database <path>", "SQLite 数据库路径")
    .option("--log-level <level>", "日志级别", "info");

  program
    .command("init")
    .description("在 Git 工作区初始化 .finish 数据库")
    .argument("[workspace]", "Git 工作区", process.cwd())
    .action((workspace: string, _options: unknown, command: Command) => {
      const workspaceRoot = requireGitWorkspace(workspace);
      return withContext(command, workspaceRoot, (context) => {
        printJson({
          status: "initialized",
          workspacePath: context.config.workspacePath,
          databasePath: context.config.databasePath,
          registeredRoles: context.roles.list().map((role) => role.id),
          registeredTools: context.tools.list().map((tool) => tool.name),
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
    .option("--workspace <path>", "Git 工作区", process.cwd())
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
        const workspaceRoot = requireGitWorkspace(options.workspace);
        return withContext(command, workspaceRoot, (context) => {
          const created = context.tasks.create({
            title: options.title,
            objective: options.objective,
            workspacePath: workspaceRoot,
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
    .option("--workspace <path>", "Git 工作区", process.cwd())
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
    .command("list")
    .description("列出当前数据库中的任务")
    .option("--workspace <path>", "Git 工作区", process.cwd())
    .action((options: { workspace: string }, command: Command) =>
      withContext(command, resolve(options.workspace), (context) => printJson(context.tasks.list())),
    );

  task
    .command("show")
    .description("按 ID 查询任务")
    .argument("<task-id>", "任务 ID")
    .option("--workspace <path>", "Git 工作区", process.cwd())
    .action((taskId: string, options: { workspace: string }, command: Command) =>
      withContext(command, resolve(options.workspace), (context) =>
        printJson(context.tasks.get(taskId)),
      ),
    );

  task
    .command("events")
    .description("查询 Task 追加式审计事件")
    .argument("<task-id>", "任务 ID")
    .option("--workspace <path>", "Git 工作区", process.cwd())
    .action((taskId: string, options: { workspace: string }, command: Command) =>
      withContext(command, resolve(options.workspace), (context) =>
        printJson(context.tasks.events(taskId)),
      ),
    );

  task
    .command("iterations")
    .description("查询 Task 的持久化 Iteration")
    .argument("<task-id>", "任务 ID")
    .option("--workspace <path>", "Git 工作区", process.cwd())
    .action((taskId: string, options: { workspace: string }, command: Command) =>
      withContext(command, resolve(options.workspace), (context) =>
        printJson(context.runtime.listIterations(taskId)),
      ),
    );

  task
    .command("evidence")
    .description("查询 Task 的持久化 Evidence")
    .argument("<task-id>", "任务 ID")
    .option("--workspace <path>", "Git 工作区", process.cwd())
    .action((taskId: string, options: { workspace: string }, command: Command) =>
      withContext(command, resolve(options.workspace), (context) =>
        printJson(context.runtime.listEvidence(taskId)),
      ),
    );

  program
    .command("roles")
    .description("查询已注册的 MVP Agent Role")
    .action((_options: unknown, command: Command) =>
      withContext(command, process.cwd(), (context) => printJson(context.roles.list())),
    );

  program
    .command("tools")
    .description("查询已注册的 M1 工具")
    .action((_options: unknown, command: Command) =>
      withContext(command, process.cwd(), (context) =>
        printJson(
          context.tools.list().map((tool) => ({
            name: tool.name,
            description: tool.description,
            riskLevel: tool.riskLevel,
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
