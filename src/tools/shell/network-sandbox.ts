import { access, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { FinishError } from "../../shared/errors.js";

export class NetworkSandboxError extends FinishError {
  public constructor(message: string) {
    super(message, "NETWORK_SANDBOX_UNAVAILABLE");
  }
}

export interface SandboxedCommand {
  executable: string;
  args: string[];
}

function sandboxLiteral(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
}

export async function denyNetworkCommand(
  executable: string,
  args: readonly string[],
  writableRoots: readonly string[],
): Promise<SandboxedCommand> {
  if (process.platform !== "darwin") {
    throw new NetworkSandboxError(
      `network and filesystem isolated shell backend is unavailable on ${process.platform}`,
    );
  }
  const sandbox = "/usr/bin/sandbox-exec";
  await access(sandbox);
  const roots = new Set<string>();
  for (const root of [...writableRoots, tmpdir()]) {
    roots.add(await realpath(root));
  }
  const writeRules = [...roots]
    .map((root) => `(subpath "${sandboxLiteral(root)}")`)
    .join(" ");
  const profile = [
    "(version 1)",
    "(allow default)",
    "(deny network*)",
    "(deny file-write*)",
    `(allow file-write* ${writeRules})`,
  ].join(" ");
  return {
    executable: sandbox,
    args: ["-p", profile, executable, ...args],
  };
}
