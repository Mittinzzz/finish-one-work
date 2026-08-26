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
import type {
  AgentNode,
  MultiAgentEvent,
} from "../runtime/react/multi-agent-runtime.js";
import type { AgentEvent } from "../runtime/react/types.js";
import { FinishError } from "../shared/errors.js";
import {
  createTerminalTheme,
  renderHelp,
  renderMessage,
  renderPanel,
  renderPrompt,
  renderStatus,
  renderWelcome,
  type TerminalTheme,
} from "./terminal-ui.js";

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
  "web.search",
  "web.fetch",
] as const;

const WRITE_TOOLS = [
  "fs.list",
  "fs.read",
  "fs.search",
  "fs.edit",
  "shell.run",
] as const;

const TASK_TOOLS = [...new Set([...READ_TOOLS, ...WRITE_TOOLS])];
const GIT_TOOLS = ["git.status", "git.diff"] as const;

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

interface AgentEventDisplayOptions {
  showModelDegradations?: boolean;
  seenModelDegradations?: Set<string>;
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

function toolGuidance(observation: string): string | null {
  try {
    const parsed: unknown = JSON.parse(observation);
    if (parsed && typeof parsed === "object" && "runtimeGuidance" in parsed) {
      const guidance = (parsed as { runtimeGuidance?: unknown }).runtimeGuidance;
      if (typeof guidance === "string" && guidance.trim()) return shorten(guidance, 240);
    }
  } catch {
    return null;
  }
  return null;
}

function toolInputSummary(input: Readonly<Record<string, unknown>>): string {
  const hiddenKey = /(?:content|replacement|patch|token|secret|password|api.?key)/iu;
  const entries = Object.entries(input)
    .filter(([key, value]) => !hiddenKey.test(key) && ["string", "number", "boolean"].includes(typeof value))
    .slice(0, 3)
    .map(([key, value]) => `${key}=${shorten(String(value), 72)}`);
  return entries.length > 0 ? ` ${entries.join(" · ")}` : "";
}

export function formatAgentEvent(
  event: AgentEvent,
  theme?: TerminalTheme,
  options: AgentEventDisplayOptions = {},
): string | null {
  const muted = (text: string): string => theme?.muted(text) ?? text;
  const success = (text: string): string => theme?.success(text) ?? text;
  const danger = (text: string): string => theme?.danger(text) ?? text;
  const accent = (text: string): string => theme?.accent(text) ?? text;
  const bold = (text: string): string => theme?.bold(text) ?? text;
  if (event.type === "TURN_STARTED") {
    return `\n  ${accent("●")} ${bold(`步骤 ${event.turn}`)} ${muted("正在规划下一步")}`;
  }
  if (event.type === "MODEL_FINISHED" && event.degradations.length > 0) {
    if (!options.showModelDegradations) return null;
    const unseenDegradations = event.degradations.filter(
      (item) => !options.seenModelDegradations?.has(item),
    );
    if (unseenDegradations.length === 0) return null;
    for (const item of unseenDegradations) options.seenModelDegradations?.add(item);
    return `  ${muted("模型降级")} ${unseenDegradations.map((item) => shorten(item, 100)).join("；")}`;
  }
  if (event.type === "DECISION") {
    const details = [
      `  ${muted("原因")} ${shorten(event.decision.reason, 240)}`,
      `  ${muted("预期")} ${shorten(event.decision.expectedProgress, 240)}`,
    ];
    if (event.repaired) details.push(`  ${muted("提示")} 决策格式已自动修复`);
    if (event.decision.decision === "CALL_TOOL") {
      details.push(
        `  ${accent("↳")} ${event.decision.payload.name}${muted(toolInputSummary(event.decision.payload.input))}`,
      );
    }
    return details.join("\n");
  }
  if (event.type === "TOOL_FINISHED") {
    const marker = event.ok ? success("✓") : danger("×");
    const guidance = toolGuidance(event.observation);
    return [
      `  ${marker} ${event.toolName} ${muted(toolSummary(event.observation))}`,
      ...(guidance ? [`  ${danger("!")} ${muted(guidance)}`] : []),
    ].join("\n");
  }
  if (event.type === "TOOL_REJECTED") {
    return `  ${danger("×")} ${event.toolName} ${muted(event.reason)}`;
  }
  if (event.type === "DELEGATION_REQUESTED") {
    return `\n${accent("→")} ${event.payload.objective}`;
  }
  if (event.type === "RESULT") {
    const evidence = event.payload.evidence.length > 0
      ? `\n${muted("证据")}  ${event.payload.evidence.join("；")}`
      : "";
    const risks = event.payload.remainingRisks.length > 0
      ? `\n${muted("风险")}  ${event.payload.remainingRisks.join("；")}`
      : "";
    return `\n${accent("✦")} ${bold(event.payload.summary)}${evidence}${risks}`;
  }
  if (event.type === "ASK_USER") return `\n${accent("?")} ${event.question}`;
  if (event.type === "STOPPED") return `\n${danger("×")} ${event.reason}`;
  return null;
}

function roleName(roleId: RunnableRoleId): string {
  return {
    orchestrator: "Orchestrator",
    explorer: "Explorer",
    worker: "Worker",
    verifier: "Verifier",
  }[roleId];
}

function indentAgentText(text: string, depth: number): string {
  const indentation = "│  ".repeat(depth + 1);
  return text
    .split("\n")
    .map((line) => line ? `${indentation}${line}` : line)
    .join("\n");
}

function agentObjective(agent: AgentNode): string {
  return shorten(agent.objective, agent.depth === 0 ? 100 : 140);
}

export function formatMultiAgentEvent(
  event: MultiAgentEvent,
  theme?: TerminalTheme,
  options: AgentEventDisplayOptions = {},
): string | null {
  const muted = (text: string): string => theme?.muted(text) ?? text;
  const success = (text: string): string => theme?.success(text) ?? text;
  const danger = (text: string): string => theme?.danger(text) ?? text;
  const accent = (text: string): string => theme?.accent(text) ?? text;
  const bold = (text: string): string => theme?.bold(text) ?? text;
  if (event.type === "AGENT_STARTED") {
    const branch = event.agent.depth === 0 ? "◆" : "├─";
    const kind = event.agent.depth === 0 ? "主 Agent" : `子 Agent · 深度 ${event.agent.depth}`;
    return `\n${"│  ".repeat(event.agent.depth)}${accent(branch)} ${bold(roleName(event.agent.roleId))} ${muted(kind)}\n${"│  ".repeat(event.agent.depth + 1)}${muted(agentObjective(event.agent))}`;
  }
  if (event.type === "ROLE_ROUTED") {
    return `${"│  ".repeat(event.child.depth)}${accent("↳")} 派发给 ${bold(roleName(event.child.roleId))} ${muted(`· ${shorten(event.reason, 120)}`)}`;
  }
  if (event.type === "ROUTING_REJECTED") {
    return `${"│  ".repeat(event.parent.depth + 1)}${danger("×")} 委派被拒绝 ${muted(shorten(event.reason, 180))}`;
  }
  if (event.type === "RECOVERY_ENTERED") {
    return `${"│  ".repeat(event.agent.depth)}${accent("↻")} 进入恢复模式 ${muted(shorten(event.reason, 140))}`;
  }
  if (event.type === "AGENT_EVENT") {
    const formatted = formatAgentEvent(event.event, theme, options);
    return formatted ? indentAgentText(formatted, event.agent.depth) : null;
  }
  const final = event.outcome.finalEvent;
  const marker = final.type === "RESULT" ? success("✓") : danger("×");
  const status = final.type === "RESULT" ? "完成" : final.type === "ASK_USER" ? "等待用户" : "停止";
  return `${"│  ".repeat(event.agent.depth)}${marker} ${bold(roleName(event.agent.roleId))} ${status} ${muted(shorten(event.outcome.summary, 140))}`;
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
  localToolsEnabled: boolean,
  canRequestWrite: boolean,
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
      constraints: canRequestWrite
        ? [
            "本地文件操作仅限当前工作目录",
            "允许通过 web.search 检索公开网页并通过 web.fetch 只读提取公开网页正文",
            "仅在 Orchestrator 确认需要写入后请求本轮用户授权",
          ]
        : localToolsEnabled
          ? [
              "本地文件操作仅限当前工作目录且只读",
              "允许通过 web.search 检索公开网页并通过 web.fetch 只读提取公开网页正文",
              "禁止修改任何本地内容",
            ]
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
  theme: TerminalTheme,
  selection: ModelSelection,
  entries: readonly ConversationEntry[],
  prompt: string,
  allowedTools: readonly string[],
  eventDisplayOptions: AgentEventDisplayOptions,
  requestWriteAuthorization: (request: { objective: string }) => Promise<boolean>,
): Promise<ConversationEntry> {
  const localToolsEnabled = allowedTools.length > 0;
  const taskId = createConversationTask(context, prompt, localToolsEnabled, localToolsEnabled);
  const taskBudget = context.tasks.get(taskId).completionContract.budgets;
  let finalEvent: AgentEvent;
  write(
    output,
    `\n${renderMessage(theme, "info", "启动多 Agent 编排")}\n`,
  );
  try {
    const outcome = await context.multiAgentRuntime.run(
      {
        taskId,
        objective: prompt,
        workspacePath: context.config.workspacePath,
        providerId: selection.providerId,
        model: selection.model,
        allowedTools,
        allowWrite: false,
        requestWriteAuthorization,
        maxTurns: taskBudget.maxTurnsPerRun,
        maxModelCalls: taskBudget.maxModelCalls,
        maxWallTimeMinutes: taskBudget.maxWallTimeMinutes,
        messages: historyMessages(entries),
      },
      (event) => {
        if (event.type === "AGENT_STARTED") {
          context.runtime.appendEvent(taskId, "AGENT_STARTED", {
            instanceId: event.agent.instanceId,
            parentInstanceId: event.agent.parentInstanceId,
            roleId: event.agent.roleId,
            depth: event.agent.depth,
            objective: event.agent.objective,
          });
        } else if (event.type === "ROLE_ROUTED") {
          context.runtime.appendEvent(taskId, "ROLE_ROUTED", {
            parentInstanceId: event.parent.instanceId,
            childInstanceId: event.child.instanceId,
            roleId: event.child.roleId,
            reason: event.reason,
            source: event.source,
          });
        } else if (event.type === "AGENT_FINISHED") {
          context.runtime.appendEvent(taskId, "AGENT_FINISHED", {
            instanceId: event.agent.instanceId,
            roleId: event.agent.roleId,
            finalType: event.outcome.finalEvent.type,
            summary: event.outcome.summary,
          });
        }
        const formatted = formatMultiAgentEvent(event, theme, eventDisplayOptions);
        if (formatted) write(output, `${formatted}\n`);
      },
    );
    finalEvent = outcome.finalEvent;
    finishTask(context, taskId, finalEvent);
  } catch (error) {
    context.tasks.transition(taskId, "BLOCKED");
    throw error;
  }
  write(output, "\n");
  return {
    taskId,
    prompt,
    response: eventResponse(finalEvent),
    roleId: "orchestrator",
    createdAt: new Date().toISOString(),
  };
}

export async function runInteractive(options: InteractiveOptions = {}): Promise<void> {
  const workspacePath = resolve(options.workspacePath ?? process.cwd());
  const writeEnabled = true;
  const allowedTools = findGitWorkspace(workspacePath)
    ? [...TASK_TOOLS, ...GIT_TOOLS]
    : [...TASK_TOOLS];
  loadLocalModelEnvironment(options.modelEnvironmentHome);
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const theme = createTerminalTheme(output);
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
  const eventDisplayOptions: AgentEventDisplayOptions = {
    showModelDegradations: config.logLevel === "debug" || config.logLevel === "trace",
    seenModelDegradations: new Set<string>(),
  };
  const context = createAppContext(config);
  const interactiveTerminal =
    input === process.stdin &&
    output === process.stdout &&
    process.stdin.isTTY &&
    process.stdout.isTTY;
  const terminal = createInterface({
    input,
    output,
    terminal: interactiveTerminal,
  });
  const entries: ConversationEntry[] = [];
  const current = selection;
  const lines = interactiveTerminal ? null : terminal[Symbol.asyncIterator]();
  let interrupted = false;
  terminal.on("SIGINT", () => {
    interrupted = true;
    terminal.close();
  });
  const nextLine = async (prompt: string): Promise<string | null> => {
    try {
      if (interactiveTerminal) return (await terminal.question(prompt)).trim();
      write(output, prompt);
      if (!lines) return null;
      const next = await lines.next();
      return next.done ? null : next.value.trim();
    } catch {
      return null;
    }
  };

  write(
    output,
    `\n${renderWelcome(theme, {
      provider: current.providerId,
      model: current.model,
      workspace: workspacePath,
      writeEnabled,
      credentialReady: hasCredential(current.providerId),
    })}\n\n`,
  );

  try {
    while (!interrupted) {
      const line = await nextLine(renderPrompt(theme));
      if (line === null) break;
      if (!line) continue;
      if (line === "/exit" || line === "/quit") break;
      if (line === "/help") {
        write(output, `\n${renderHelp(theme)}\n\n`);
        continue;
      }
      if (line === "/status") {
        write(
          output,
          `\n${renderStatus(theme, {
            provider: current.providerId,
            model: current.model,
            workspace: workspacePath,
            writeEnabled,
            turns: entries.length,
            credentialReady: hasCredential(current.providerId),
          })}\n\n`,
        );
        continue;
      }
      if (line === "/history") {
        if (entries.length === 0) {
          write(output, `${renderMessage(theme, "info", "当前会话还没有历史记录")}\n`);
        } else {
          write(
            output,
            `\n${renderPanel(
              theme,
              "HISTORY",
              entries.map((entry, index) => ({
                label: String(index + 1),
                value: `${theme.muted(`[${entry.roleId}]`)} ${shorten(entry.prompt, 100)}`,
              })),
            )}\n\n`,
          );
        }
        continue;
      }
      if (line === "/clear") {
        entries.splice(0);
        write(output, `${renderMessage(theme, "success", "已清空对话上下文")}\n`);
        continue;
      }
      if (line === "/model" || line.startsWith("/model ")) {
        const changed = parseModelCommand(line, current);
        if (changed) {
          current.providerId = changed.providerId;
          current.model = changed.model;
          write(
            output,
            `${renderMessage(theme, "success", `已切换到 ${current.providerId}/${current.model}`)}\n`,
          );
        } else {
          write(output, `${renderMessage(theme, "info", `${current.providerId}/${current.model}`)}\n`);
        }
        continue;
      }
      if (line.startsWith("/")) {
        write(output, `${renderMessage(theme, "warning", "未知命令，使用 /help 查看可用命令")}\n`);
        continue;
      }

      try {
        const entry = await runTurn(
          context,
          output,
          theme,
          current,
          entries,
          line,
          allowedTools,
          eventDisplayOptions,
          async ({ objective }) => {
            write(output, `\n${renderMessage(theme, "info", `Orchestrator 准备派发写入任务：${shorten(objective, 120)}`)}\n`);
            const answer = (await nextLine(
              `${renderMessage(theme, "warning", "允许修改文件并运行检查吗？")} ${theme.muted("[y/N]")} `,
            ))?.toLowerCase();
            const authorized = Boolean(answer && ["y", "yes", "是"].includes(answer));
            if (!authorized) {
              write(
                output,
                `${renderMessage(theme, "info", "未授权写入，Orchestrator 将继续只读处理")}\n`,
              );
            }
            return authorized;
          },
        );
        entries.push(entry);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        write(output, `\n${renderMessage(theme, "error", message)}\n\n`);
      }
    }
  } finally {
    terminal.close();
    context.close();
  }
  write(output, `\n${renderMessage(theme, "success", "会话已结束")}\n`);
}