import { homedir } from "node:os";
import { sep } from "node:path";
import type { Writable } from "node:stream";

export interface TerminalTheme {
  readonly color: boolean;
  accent(text: string): string;
  bold(text: string): string;
  muted(text: string): string;
  success(text: string): string;
  warning(text: string): string;
  danger(text: string): string;
}

export interface PanelRow {
  label: string;
  value: string;
}

function colorize(enabled: boolean, code: string, text: string): string {
  return enabled ? `\u001B[${code}m${text}\u001B[0m` : text;
}

function colorEnabled(output?: Writable): boolean {
  if (process.env.NO_COLOR !== undefined || process.env.TERM === "dumb") return false;
  if (process.env.FORCE_COLOR === "0") return false;
  if (process.env.FORCE_COLOR !== undefined) return true;
  return Boolean((output as Writable & { isTTY?: boolean } | undefined)?.isTTY);
}

export function createTerminalTheme(output?: Writable): TerminalTheme {
  const color = colorEnabled(output);
  return {
    color,
    accent: (text) => colorize(color, "38;5;173", text),
    bold: (text) => colorize(color, "1", text),
    muted: (text) => colorize(color, "38;5;245", text),
    success: (text) => colorize(color, "38;5;114", text),
    warning: (text) => colorize(color, "38;5;180", text),
    danger: (text) => colorize(color, "38;5;203", text),
  };
}

export function compactPath(path: string, maximum = 72): string {
  const home = homedir();
  const relative = path === home
    ? "~"
    : path.startsWith(`${home}${sep}`)
      ? `~${path.slice(home.length)}`
      : path;
  if (relative.length <= maximum) return relative;
  return `…${relative.slice(-(maximum - 1))}`;
}

export function renderPanel(
  theme: TerminalTheme,
  title: string,
  rows: readonly PanelRow[],
  footer?: string,
): string {
  const labelWidth = Math.max(4, ...rows.map((row) => row.label.length));
  const lines = [
    `${theme.accent(theme.bold(title))} ${theme.muted("────────────────────────────────")}`,
  ];
  for (const row of rows) {
    lines.push(
      `${theme.muted(row.label.toUpperCase().padEnd(labelWidth))}  ${row.value}`,
    );
  }
  if (footer) lines.push(theme.muted(footer));
  return lines.join("\n");
}

export function renderWelcome(
  theme: TerminalTheme,
  options: {
    provider: string;
    model: string;
    workspace: string;
    writeEnabled: boolean;
    credentialReady: boolean;
  },
): string {
  const mode = options.writeEnabled
    ? theme.success("可读写 · 写入前确认")
    : theme.warning("安全聊天 · 本地工具关闭");
  const auth = options.credentialReady
    ? theme.success("已配置")
    : theme.warning("未配置");
  return renderPanel(
    theme,
    "FINISH / WORKSPACE",
    [
      {
        label: "model",
        value: `${theme.bold(options.model)} ${theme.muted(`· ${options.provider}`)}`,
      },
      { label: "path", value: compactPath(options.workspace) },
      { label: "mode", value: mode },
      { label: "auth", value: auth },
    ],
    "READY  输入任务，/help 查看命令",
  );
}

export function renderStatus(
  theme: TerminalTheme,
  options: {
    provider: string;
    model: string;
    workspace: string;
    writeEnabled: boolean;
    turns: number;
    credentialReady: boolean;
  },
): string {
  return renderPanel(
    theme,
    "FINISH / SESSION",
    [
      { label: "model", value: `${options.provider} / ${options.model}` },
      { label: "path", value: compactPath(options.workspace) },
      {
        label: "mode",
        value: options.writeEnabled
          ? theme.success("可读写 · 写入前确认")
          : theme.warning("安全聊天 · 本地工具关闭"),
      },
      { label: "turns", value: String(options.turns) },
      {
        label: "auth",
        value: options.credentialReady ? theme.success("已配置") : theme.warning("未配置"),
      },
    ],
  );
}

export function renderHelp(theme: TerminalTheme): string {
  return renderPanel(
    theme,
    "FINISH / COMMANDS",
    [
      { label: "/help", value: "查看命令" },
      { label: "/model", value: "查看当前模型" },
      { label: "/model <model>", value: "切换模型" },
      { label: "/model <provider> <model>", value: "切换服务与模型" },
      { label: "/status", value: "查看会话状态" },
      { label: "/history", value: "查看本次会话历史" },
      { label: "/clear", value: "清空对话上下文" },
      { label: "/exit", value: "退出" },
    ],
    "Ctrl+C 也可以退出",
  );
}

export function renderPrompt(theme: TerminalTheme): string {
  return `${theme.muted("finish")} ${theme.accent(theme.bold("›"))} `;
}

export function renderMessage(
  theme: TerminalTheme,
  kind: "info" | "success" | "warning" | "error",
  text: string,
): string {
  const marker = {
    info: theme.accent("·"),
    success: theme.success("✓"),
    warning: theme.warning("!"),
    error: theme.danger("×"),
  }[kind];
  return `  ${marker} ${text}`;
}
