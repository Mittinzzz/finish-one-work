import { execFileSync } from "node:child_process";
import { resolve } from "node:path";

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
