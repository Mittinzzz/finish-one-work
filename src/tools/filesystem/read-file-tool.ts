import { readFile } from "node:fs/promises";
import { z } from "zod";
import type { Tool } from "../registry/types.js";
import { resolveReadableWorkspacePath } from "./workspace-path.js";

const ReadFileInputSchema = z.object({
  path: z.string().min(1),
  offset: z.number().int().nonnegative().default(0),
  limit: z.number().int().positive().max(65_536).default(16_384),
});

export const readFileTool: Tool<
  z.infer<typeof ReadFileInputSchema>,
  { path: string; content: string; totalCharacters: number; truncated: boolean }
> = {
  name: "fs.read",
  description: "读取工作区内 UTF-8 文本文件的指定字符范围",
  inputSchema: ReadFileInputSchema,
  riskLevel: "read",
  async execute(input, context) {
    const startedAt = Date.now();
    const path = await resolveReadableWorkspacePath(context.workspacePath, input.path);
    const content = await readFile(path, "utf8");
    const selected = content.slice(input.offset, input.offset + input.limit);
    return {
      ok: true,
      output: {
        path,
        content: selected,
        totalCharacters: content.length,
        truncated: input.offset + selected.length < content.length,
      },
      summary: `读取 ${input.path} 的 ${selected.length} 个字符`,
      durationMs: Date.now() - startedAt,
      evidence: { path, offset: input.offset, characters: selected.length },
      sideEffects: [],
    };
  },
};
