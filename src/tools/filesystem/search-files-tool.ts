import { readdir, readFile } from "node:fs/promises";
import { extname, relative } from "node:path";
import { z } from "zod";
import type { Tool } from "../registry/types.js";
import { resolveReadableWorkspacePath } from "./workspace-path.js";

const SearchFilesInputSchema = z.object({
  query: z.string().min(1).max(500),
  path: z.string().default("."),
  maxResults: z.number().int().positive().max(100).default(30),
});

const TEXT_EXTENSIONS = new Set([
  ".ts", ".tsx", ".js", ".jsx", ".json", ".md", ".txt", ".yaml", ".yml", ".sql", ".css", ".html",
]);

interface SearchMatch {
  path: string;
  line: number;
  text: string;
}

async function walk(directory: string, root: string, query: string, limit: number): Promise<SearchMatch[]> {
  const matches: SearchMatch[] = [];
  const pending = [directory];
  while (pending.length > 0 && matches.length < limit) {
    const current = pending.shift();
    if (!current) break;
    for (const entry of await readdir(current, { withFileTypes: true })) {
      if ([".git", ".finish", "node_modules", "dist", "coverage"].includes(entry.name)) continue;
      const path = `${current}/${entry.name}`;
      if (entry.isDirectory()) {
        pending.push(path);
      } else if (entry.isFile() && TEXT_EXTENSIONS.has(extname(entry.name).toLowerCase())) {
        const lines = (await readFile(path, "utf8")).split(/\r?\n/);
        for (let index = 0; index < lines.length && matches.length < limit; index += 1) {
          const line = lines[index] ?? "";
          if (line.includes(query)) {
            matches.push({ path: relative(root, path), line: index + 1, text: line.slice(0, 500) });
          }
        }
      }
      if (matches.length >= limit) break;
    }
  }
  return matches;
}

export const searchFilesTool: Tool<
  z.infer<typeof SearchFilesInputSchema>,
  { matches: SearchMatch[]; truncated: boolean }
> = {
  name: "fs.search",
  description: "在工作区文本文件中执行字面量搜索，跳过依赖、构建和运行数据目录",
  inputSchema: SearchFilesInputSchema,
  riskLevel: "read",
  async execute(input, context) {
    const startedAt = Date.now();
    const root = await resolveReadableWorkspacePath(context.workspacePath, ".", true);
    const directory = await resolveReadableWorkspacePath(context.workspacePath, input.path, true);
    const matches = await walk(directory, root, input.query, input.maxResults);
    return {
      ok: true,
      output: { matches, truncated: matches.length >= input.maxResults },
      summary: `找到 ${matches.length} 个匹配`,
      durationMs: Date.now() - startedAt,
      evidence: { query: input.query, count: matches.length },
      sideEffects: [],
    };
  },
};
