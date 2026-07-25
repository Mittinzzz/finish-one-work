import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { FinishError } from "../shared/errors.js";

export class WorkspacePolicyError extends FinishError {
  public constructor(message: string) {
    super(message, "WORKSPACE_POLICY_REJECTED");
  }
}

export function requireGitWorkspace(workspacePath: string): string {
  const resolvedWorkspace = resolve(workspacePath);
  try {
    const root = execFileSync(
      "git",
      ["-C", resolvedWorkspace, "rev-parse", "--show-toplevel"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    ).trim();
    return resolve(root);
  } catch {
    throw new WorkspacePolicyError(
      `MVP write tasks require a Git repository: ${resolvedWorkspace}`,
    );
  }
}
