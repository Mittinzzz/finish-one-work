import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { createInterface } from "node:readline/promises";
import type { Readable, Writable } from "node:stream";
import { resolve } from "node:path";
import type { RunnableRoleId } from "../agent/roles/types.js";
import { createAppContext, type AppContext } from "../app/context.js";
import { loadConfig, type AppConfig } from "../config/config.js";
import { findGitWorkspace } from "../policy/workspace-policy.js";
import {
  ModelProviderIdSchema,
  type InternalModelMessage,
  type ModelProviderId,
} from "../runtime/model/types.js";
import type { AgentEvent } from "../runtime/react/types.js";
import { FinishError } from "../shared/errors.js";

const MODEL_ENVIRONMENT_NAMES = new Set([
  "FINISH_MODEL_PROVIDER",
  "FINISH_MODEL",
  "FINISH_OPENAI_MODEL",
  "FINISH_ANTHROPIC_MODEL",
  "FINISH_GEMINI_MODEL",
  "FINISH_OPENAI_COMPATIBLE_BASE_URL",
  "FINISH_OPENAI_COMPATIBLE_API_KEY_ENV",
  "FINISH_OPENAI_COMPATIBLE_MODEL",
]);

function isAllowedModelEnvironmentName(name: string): boolean {
  return MODEL_ENVIRONMENT_NAMES.has(name) || /^[A-Z][A-Z0-9_]*_API_KEY$/u.test(name);
}

const READ_TOOLS = [
  "fs.list",
  "fs.read",
  "fs.search",
  "shell.readonly",
  "git.status",
  "git.diff",
] as const;

const WRITE_TOOLS = [
  "fs.list",
  "fs.read",
  "fs.search",
  "fs.edit",
  "shell.run",
  "git.status",
  "git.diff",
] as const;

const WRITE_INTENT =
  /(?:修复|修改|实现|添加|新增|删除|重构|更新|替换|创建|生成|改成|改为|写入|运行.{0,4}(?:测试|检查)|测试|验证|fix|change|implement|add|remove|delete|refactor|update|edit|write|create|run\s+(?:tests?|lint|typecheck)|test\b)/iu;

interface ConversationEntry {
  taskId: string;
  prompt: string;
  response: string;
  roleId: RunnableRoleId;
  createdAt: string;
}

interface ModelSelection {
  providerId: ModelProviderId;
  model: string;
}

export interface InteractiveOptions {
  workspacePath?: string;
  dataDirectory?: string;
  databasePath?: string;
  logLevel?: AppConfig["logLevel"];
  providerId?: ModelProviderId;
  model?: string;
  modelEnvironmentHome?: string;
  input?: Readable;
  output?: Writable;
}

function unquoteEnvValue(rawValue: string): string {
  const value = rawValue.trim();
  if (value.length < 2) return value;
  const quote = value[0];
  if ((quote !== "\"" && quote !== "'") || value.at(-1) !== quote) return value;
  const inner = value.slice(1, -1);
  return quote === "\""
    ? inner.replaceAll("\\n", "\n").replaceAll("\\r", "\r").replaceAll("\\t", "\t")
    : inner;
}

export function loadLocalModelEnvironment(homeDirectory = homedir()): string | null {
  const filePath = resolve(homeDirectory, ".finish", "model-keys.env");
  if (!existsSync(filePath)) return null;
  if (process.platform !== "win32" && (statSync(filePath).mode & 0o077) !== 0) {
    throw new FinishError(
      `${filePath} 权限过宽，请执行 chmod 600 ${filePath}`,
      "INSECURE_MODEL_ENV_FILE",
    );
  }
  const content = readFileSync(filePath, "utf8");
  for (const line of content.split(/\r?\n/u)) {
    const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/u);
    if (!match?.[1] || match[2] === undefined) continue;
    if (!isAllowedModelEnvironmentName(match[1])) continue;
    if (process.env[match[1]] === undefined) {
      process.env[match[1]] = unquoteEnvValue(match[2]);
    }
  }
  return filePath;
}

function defaultProvider(): ModelProviderId {
  const configured = process.env.FINISH_MODEL_PROVIDER;
  if (configured) return ModelProviderIdSchema.parse(configured);
  if (process.env.DEEPSEEK_API_KEY) return "openai-compatible";
  if (process.env.OPENAI_API_KEY) return "openai";
  if (process.env.ANTHROPIC_API_KEY) return "anthropic";
  if (process.env.GEMINI_API_KEY) return "gemini";
  return "openai-compatible";
}

function defaultModel(providerId: ModelProviderId): string {
  if (process.env.FINISH_MODEL) return process.env.FINISH_MODEL;
  if (providerId === "openai-compatible") {
    return process.env.FINISH_OPENAI_COMPATIBLE_MODEL ?? "deepseek-chat";
  }
  if (providerId === "openai") return process.env.FINISH_OPENAI_MODEL ?? "gpt-5-mini";
  if (providerId === "anthropic") {
    return process.env.FINISH_ANTHROPIC_MODEL ?? "claude-sonnet-4-6";
  }
  return process.env.FINISH_GEMINI_MODEL ?? "gemini-2.5-flash";
}

function hasCredential(providerId: ModelProviderId): boolean {
  if (providerId === "openai") return Boolean(process.env.OPENAI_API_KEY);
  if (providerId === "anthropic") return Boolean(process.env.ANTHROPIC_API_KEY);
  if (providerId === "gemini") return Boolean(process.env.GEMINI_API_KEY);
  const envName = process.env.FINISH_OPENAI_COMPATIBLE_API_KEY_ENV ?? "DEEPSEEK_API_KEY";
  return Boolean(process.env[envName]);
}

export function chooseRole(prompt: string): RunnableRoleId {
  return WRITE_INTENT.test(prompt) ? "worker" : "explorer";
}

function shorten(value: string, maximum = 180): string {
  const compact = value.replaceAll(/\s+/gu, " ").trim();
  return compact.length <= maximum ? compact : `${compact.slice(0, maximum - 1)}…`;
}

function toolSummary(observation: string): string {
  try {
    const parsed: unknown = JSON.parse(observation);
    if (parsed && typeof parsed === "object" && "summary" in parsed) {
      const summary = (parsed as { summary?: unknown }).summary;
      if (typeof summary === "string") return shorten(summary);
    }
  } catch {
    return shorten(observation);
  }
  return shorten(observation);
}

export function formatAgentEvent(event: AgentEvent): string | null {
  if (event.type === "TURN_STARTED") return `  · 思考第 ${event.turn} 步`;
  if (event.type === "DECISION" && event.decision.decision === "CALL_TOOL") {
    return `  → ${event.decision.payload.name}`;
  }
  if (event.type === "TOOL_FINISHED") {
    return `  ${event.ok ? "✓" : "×"} ${event.toolName}: ${toolSummary(event.observation)}`;
  }
  if (event.type === "TOOL_REJECTED") return `  × ${event.toolName}: ${event.reason}`;
  if (event.type === "DELEGATION_REQUESTED") {
    return `\n需要后续处理：${event.payload.objective}`;
  }
  if (event.type === "RESULT") {
    const evidence = event.payload.evidence.length > 0
      ? `\n证据：${event.payload.evidence.join("；")}`
      : "";
    const risks = event.payload.remainingRisks.length > 0
      ? `\n剩余风险：${event.payload.remainingRisks.join("；")}`
      : "";
    return `\n${event.payload.summary}${evidence}${risks}`;
  }
  if (event.type === "ASK_USER") return `\n需要你回答：${event.question}`;
  if (event.type === "STOPPED") return `\n已停止：${event.reason}`;
  return null;
}

function historyMessages(entries: readonly ConversationEntry[]): InternalModelMessage[] {
  return entries.slice(-8).flatMap((entry) => [
    { role: "user" as const, content: entry.prompt, toolCalls: [] },
    { role: "assistant" as const, content: entry.response, toolCalls: [] },
  ]);
}

function taskTitle(prompt: string): string {
  return shorten(prompt, 60) || "交互式任务";
}

function createConversationTask(
  context: AppContext,
  prompt: string,
  writeEnabled: boolean,
): string {
  const task = context.tasks.create({
    title: taskTitle(prompt),
    objective: prompt,
    workspacePath: context.config.workspacePath,
    completionContract: {
      objective: prompt,
      successCriteria: [
        {
          id: "user-review",
          description: "用户在交互会话中复核本轮结果",
          verification: {
            type: "human",
            instructions: "检查回答、文件差异和测试证据是否满足本轮要求",
          },
        },
      ],
      constraints: writeEnabled
        ? ["只在当前 Git 工作区内操作", "写操作必须获得本轮用户授权"]
        : ["禁止访问本地文件或执行命令", "禁止修改任何本地内容"],
      acceptanceSource: "USER",
    },
  });
  context.tasks.transition(task.id, "READY");
  context.tasks.transition(task.id, "RUNNING");
  return task.id;
}

function finishTask(context: AppContext, taskId: string, finalEvent: AgentEvent | null): void {
  if (!finalEvent) {
    context.tasks.transition(taskId, "BLOCKED");
  } else if (finalEvent.type === "STOPPED") {
    context.tasks.transition(taskId, finalEvent.status);
  } else if (finalEvent.type === "DELEGATION_REQUESTED") {
    context.tasks.transition(taskId, "PAUSED");
  } else {
    context.tasks.transition(taskId, "WAITING_USER");
  }
}

function eventResponse(event: AgentEvent | null): string {
  if (!event) return "本轮没有产生结果。";
  if (event.type === "RESULT") {
    return [
      event.payload.summary,
      ...event.payload.evidence.map((item) => `证据：${item}`),
      ...event.payload.remainingRisks.map((item) => `风险：${item}`),
    ].join("\n");
  }
  if (event.type === "ASK_USER") return `需要用户回答：${event.question}`;
  if (event.type === "DELEGATION_REQUESTED") return `需要后续处理：${event.payload.objective}`;
  if (event.type === "STOPPED") return `已停止：${event.reason}`;
  return "本轮执行已结束。";
}

function helpText(): string {
  return [
    "可用命令：",
    "  /help                     查看帮助",
    "  /model                    查看当前模型",
    "  /model <model>            切换当前 Provider 的模型",
    "  /model <provider> <model> 切换 Provider 和模型",
    "  /status                   查看会话状态",
    "  /history                  查看本次会话历史",
    "  /clear                    清空对话上下文",
    "  /exit                     退出",
  ].join("\n");
}

function parseModelCommand(line: string, current: ModelSelection): ModelSelection | null {
  const parts = line.trim().split(/\s+/u).slice(1);
  if (parts.length === 0) return null;
  if (parts.length === 1 && parts[0]) return { ...current, model: parts[0] };
  const provider = ModelProviderIdSchema.parse(parts[0]);
  const model = parts.slice(1).join(" ");
  if (!model) throw new FinishError("/model 需要模型名称", "INVALID_INTERACTIVE_COMMAND");
  return { providerId: provider, model };
}

function write(output: Writable, text: string): void {
  output.write(text);
}

async function runTurn(
  context: AppContext,
  output: Writable,
  selection: ModelSelection,
  entries: readonly ConversationEntry[],
  prompt: string,
  roleId: RunnableRoleId,
  gitEnabled: boolean,
): Promise<ConversationEntry> {
  const taskId = createConversationTask(context, prompt, gitEnabled);
  const role = context.roles.get(roleId);
  const roleTools = roleId === "worker" ? [...WRITE_TOOLS] : [...READ_TOOLS];
  const allowedTools = gitEnabled ? roleTools : [];
  let finalEvent: AgentEvent | null = null;
  write(output, `\n${roleId === "worker" ? "执行" : "分析"}中…\n`);
  try {
    for await (const event of context.reactRuntime.run({
      taskId,
      instanceId: randomUUID(),
      iterationId: randomUUID(),
      roleId,
      objective: prompt,
      workspacePath: context.config.workspacePath,
      providerId: selection.providerId,
      model: selection.model,
      allowedTools,
      allowedRiskLevels: roleId === "worker" ? ["read", "write"] : ["read"],
      maxTurns: Math.min(role.runtime.maxTurns, 12),
      maxToolCalls: Math.min(role.runtime.maxToolCalls, 24),
      maxModelCalls: 14,
      messages: historyMessages(entries),
    })) {
      if (["RESULT", "ASK_USER", "STOPPED", "DELEGATION_REQUESTED"].includes(event.type)) {
        finalEvent = event;
      }
      const formatted = formatAgentEvent(event);
      if (formatted) write(output, `${formatted}\n`);
    }
    finishTask(context, taskId, finalEvent);
  } catch (error) {
    context.tasks.transition(taskId, "BLOCKED");
    throw error;
  }
  return {
    taskId,
    prompt,
    response: eventResponse(finalEvent),
    roleId,
    createdAt: new Date().toISOString(),
  };
}

export async function runInteractive(options: InteractiveOptions = {}): Promise<void> {
  const requestedWorkspace = resolve(options.workspacePath ?? process.cwd());
  const gitWorkspace = findGitWorkspace(requestedWorkspace);
  const workspacePath = gitWorkspace ?? requestedWorkspace;
  const writeEnabled = gitWorkspace !== null;
  const environmentFile = loadLocalModelEnvironment(options.modelEnvironmentHome);
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const selection: ModelSelection = {
    providerId: options.providerId ?? defaultProvider(),
    model: options.model ?? defaultModel(options.providerId ?? defaultProvider()),
  };
  const config = loadConfig({
    workspacePath,
    ...(options.dataDirectory ? { dataDirectory: options.dataDirectory } : {}),
    ...(options.databasePath ? { databasePath: options.databasePath } : {}),
    logLevel: options.logLevel ?? "info",
  });
  const context = createAppContext(config);
  const terminal = createInterface({
    input,
    output,
    terminal: input === process.stdin && output === process.stdout && process.stdin.isTTY && process.stdout.isTTY,
  });
  const entries: ConversationEntry[] = [];
  const current = selection;
  const lines = terminal[Symbol.asyncIterator]();
  let interrupted = false;
  terminal.on("SIGINT", () => {
    interrupted = true;
    terminal.close();
  });
  const nextLine = async (prompt: string): Promise<string | null> => {
    write(output, prompt);
    try {
      const next = await lines.next();
      return next.done ? null : next.value.trim();
    } catch {
      return null;
    }
  };

  write(
    output,
    [
      `\nFinish Agent · ${current.providerId}/${current.model}`,
      workspacePath,
      environmentFile
        ? `已自动加载本地模型配置：${environmentFile}`
        : "未找到 ~/.finish/model-keys.env。",
      writeEnabled
        ? "模式：可读写（写操作前会征求确认）"
        : "模式：安全聊天（当前目录不是 Git 仓库；未开放文件和命令工具）",
      "输入任务，或使用 /help 查看命令。\n",
    ].join("\n"),
  );

  try {
    while (!interrupted) {
      const line = await nextLine("› ");
      if (line === null) break;
      if (!line) continue;
      if (line === "/exit" || line === "/quit") break;
      if (line === "/help") {
        write(output, `${helpText()}\n`);
        continue;
      }
      if (line === "/status") {
        write(
          output,
          [
            `Provider：${current.providerId}`,
            `模型：${current.model}`,
            `工作区：${workspacePath}`,
            `模式：${writeEnabled ? "可读写（写操作需确认）" : "安全聊天（无本地工具）"}`,
            `会话轮数：${entries.length}`,
            `凭证：${hasCredential(current.providerId) ? "已配置" : "未配置"}`,
          ].join("\n") + "\n",
        );
        continue;
      }
      if (line === "/history") {
        if (entries.length === 0) {
          write(output, "当前会话还没有历史记录。\n");
        } else {
          write(
            output,
            `${entries.map((entry, index) => `${index + 1}. [${entry.roleId}] ${shorten(entry.prompt, 100)}`).join("\n")}\n`,
          );
        }
        continue;
      }
      if (line === "/clear") {
        entries.splice(0);
        write(output, "已清空当前对话上下文。\n");
        continue;
      }
      if (line === "/model" || line.startsWith("/model ")) {
        const changed = parseModelCommand(line, current);
        if (changed) {
          current.providerId = changed.providerId;
          current.model = changed.model;
          write(output, `已切换到 ${current.providerId}/${current.model}\n`);
        } else {
          write(output, `${current.providerId}/${current.model}\n`);
        }
        continue;
      }
      if (line.startsWith("/")) {
        write(output, "未知命令。使用 /help 查看可用命令。\n");
        continue;
      }

      const roleId = chooseRole(line);
      if (roleId === "worker" && !writeEnabled) {
        write(
          output,
          "当前目录不是 Git 仓库，不能执行写操作。请先进入 Git 项目目录后重新运行 finish，或在当前目录执行 git init。\n",
        );
        continue;
      }
      if (roleId === "worker") {
        const answer = (await nextLine("本轮可能修改文件并运行检查，是否允许？ [y/N] "))
          ?.toLowerCase();
        if (!answer || !["y", "yes", "是"].includes(answer)) {
          write(output, "已取消本轮写操作。\n");
          continue;
        }
      }
      try {
        const entry = await runTurn(
          context,
          output,
          current,
          entries,
          line,
          roleId,
          writeEnabled,
        );
        entries.push(entry);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        write(output, `\n错误：${message}\n`);
      }
    }
  } finally {
    terminal.close();
    context.close();
  }
  write(output, "\n会话已结束。\n");
}