import { lstat, realpath } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { FinishError } from "../../shared/errors.js";

export class WorkspacePathError extends FinishError {
  public constructor(path: string) {
    super(`Tool path escapes workspace: ${path}`, "TOOL_PATH_REJECTED");
  }
}

export function isChildPath(root: string, target: string): boolean {
  const relativePath = relative(root, target);
  return (
    relativePath !== "" &&
    relativePath !== ".." &&
    !relativePath.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) &&
    !isAbsolute(relativePath)
  );
}

export async function resolveReadableWorkspacePath(
  workspacePath: string,
  inputPath: string,
  allowRoot = false,
): Promise<string> {
  const root = await realpath(resolve(workspacePath));
  const lexical = resolve(root, inputPath);
  if (lexical !== root && !isChildPath(root, lexical)) {
    throw new WorkspacePathError(inputPath);
  }
  if (lexical === root && !allowRoot) {
    throw new WorkspacePathError(inputPath);
  }
  const actual = await realpath(lexical);
  if (actual !== root && !isChildPath(root, actual)) {
    throw new WorkspacePathError(inputPath);
  }
  const metadata = await lstat(lexical);
  if (metadata.isSymbolicLink()) {
    throw new WorkspacePathError(inputPath);
  }
  return actual;
}

export async function nearestExistingRealPath(path: string): Promise<string> {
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
