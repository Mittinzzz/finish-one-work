import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { FinishError } from "../shared/errors.js";

export class WorkspacePolicyError extends FinishError {
  public constructor(message: string) {
    super(message, "WORKSPACE_POLICY_REJECTED");
  }
}

export function findGitWorkspace(workspacePath: string): string | null {
  const resolvedWorkspace = resolve(workspacePath);
  try {
    const root = execFileSync(
      "git",
      ["-C", resolvedWorkspace, "rev-parse", "--show-toplevel"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    ).trim();
    return resolve(root);
  } catch {
    return null;
  }
}

export function requireGitWorkspace(workspacePath: string): string {
  const resolvedWorkspace = resolve(workspacePath);
  const root = findGitWorkspace(resolvedWorkspace);
  if (root) return root;
  throw new WorkspacePolicyError(
    `MVP write tasks require a Git repository: ${resolvedWorkspace}`,
  );
}
