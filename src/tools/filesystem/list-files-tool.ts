import { readdir } from "node:fs/promises";
import { relative } from "node:path";
import { z } from "zod";
import type { Tool } from "../registry/types.js";
import { resolveReadableWorkspacePath } from "./workspace-path.js";

const ListFilesInputSchema = z.object({
  path: z.string().default("."),
  limit: z.number().int().positive().max(500).default(100),
});

export const listFilesTool: Tool<
  z.infer<typeof ListFilesInputSchema>,
  { entries: Array<{ path: string; type: "file" | "directory" | "other" }>; truncated: boolean }
> = {
  name: "fs.list",
  description: "列出工作区内目录的直接子项，不递归跟随符号链接",
  inputSchema: ListFilesInputSchema,
  riskLevel: "read",
  async execute(input, context) {
    const startedAt = Date.now();
    const root = await resolveReadableWorkspacePath(context.workspacePath, ".", true);
    const directory = await resolveReadableWorkspacePath(context.workspacePath, input.path, true);
    const items = await readdir(directory, { withFileTypes: true });
    const selected = items.slice(0, input.limit).map((item) => ({
      path: relative(root, `${directory}/${item.name}`),
      type: item.isFile() ? "file" as const : item.isDirectory() ? "directory" as const : "other" as const,
    }));
    return {
      ok: true,
      output: { entries: selected, truncated: items.length > selected.length },
      summary: `列出 ${input.path} 的 ${selected.length} 个子项`,
      durationMs: Date.now() - startedAt,
      evidence: { directory, count: selected.length },
      sideEffects: [],
    };
  },
};
