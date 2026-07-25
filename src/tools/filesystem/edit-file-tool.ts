import { lstat, mkdir, realpath, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { z } from "zod";
import { FinishError } from "../../shared/errors.js";
import type { Tool } from "../registry/types.js";

const EditFileInputSchema = z.object({
  path: z.string().min(1),
  content: z.string(),
});

export class ToolPathError extends FinishError {
  public constructor(path: string) {
    super(`Tool path escapes workspace: ${path}`, "TOOL_PATH_REJECTED");
  }
}

function isChildPath(root: string, target: string): boolean {
  const relativePath = relative(root, target);
  return (
    relativePath !== "" &&
    relativePath !== ".." &&
    !relativePath.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) &&
    !isAbsolute(relativePath)
  );
}

async function nearestExistingRealPath(path: string): Promise<string> {
  let candidate = path;
  while (true) {
    try {
      return await realpath(candidate);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
      const parent = dirname(candidate);
      if (parent === candidate) {
        throw error;
      }
      candidate = parent;
    }
  }
}

async function resolveWorkspacePath(workspacePath: string, inputPath: string): Promise<string> {
  const root = await realpath(resolve(workspacePath));
  const target = resolve(root, inputPath);
  if (!isChildPath(root, target)) {
    throw new ToolPathError(inputPath);
  }

  const existingParent = await nearestExistingRealPath(dirname(target));
  if (existingParent !== root && !isChildPath(root, existingParent)) {
    throw new ToolPathError(inputPath);
  }
  await mkdir(dirname(target), { recursive: true });
  const realParent = await realpath(dirname(target));
  if (realParent !== root && !isChildPath(root, realParent)) {
    throw new ToolPathError(inputPath);
  }

  try {
    const metadata = await lstat(target);
    if (metadata.isSymbolicLink() || metadata.nlink > 1) {
      throw new ToolPathError(inputPath);
    }
  } catch (error) {
    if (error instanceof ToolPathError) {
      throw error;
    }
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }
  return target;
}

export const editFileTool: Tool<
  z.infer<typeof EditFileInputSchema>,
  { path: string; bytesWritten: number }
> = {
  name: "fs.edit",
  description: "在工作区内写入一个 UTF-8 文本文件",
  inputSchema: EditFileInputSchema,
  riskLevel: "write",
  async execute(input, context) {
    const startedAt = Date.now();
    const target = await resolveWorkspacePath(context.workspacePath, input.path);
    await writeFile(target, input.content, "utf8");
    const bytesWritten = Buffer.byteLength(input.content);
    return {
      ok: true,
      output: { path: target, bytesWritten },
      summary: `已写入 ${input.path}（${bytesWritten} 字节）`,
      durationMs: Date.now() - startedAt,
      evidence: { path: target, bytesWritten },
      sideEffects: [target],
    };
  },
};
