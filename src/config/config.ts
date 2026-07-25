import { resolve } from "node:path";
import { z } from "zod";

export const LogLevelSchema = z.enum([
  "fatal",
  "error",
  "warn",
  "info",
  "debug",
  "trace",
  "silent",
]);

const ConfigInputSchema = z.object({
  workspacePath: z.string().min(1).default(() => process.cwd()),
  dataDirectory: z.string().min(1).optional(),
  databasePath: z.string().min(1).optional(),
  logLevel: LogLevelSchema.default("info"),
});

export interface AppConfig {
  workspacePath: string;
  dataDirectory: string;
  databasePath: string;
  logLevel: z.infer<typeof LogLevelSchema>;
}

export type AppConfigInput = z.input<typeof ConfigInputSchema>;

export function loadConfig(input: AppConfigInput = {}): AppConfig {
  const parsed = ConfigInputSchema.parse(input);
  const workspacePath = resolve(parsed.workspacePath);
  const dataDirectory = resolve(
    parsed.dataDirectory ?? process.env.FINISH_DATA_DIR ?? resolve(workspacePath, ".finish"),
  );
  const configuredDatabasePath =
    parsed.databasePath ?? process.env.FINISH_DB_PATH ?? resolve(dataDirectory, "finish.db");
  const databasePath = configuredDatabasePath === ":memory:"
    ? configuredDatabasePath
    : resolve(configuredDatabasePath);

  return {
    workspacePath,
    dataDirectory,
    databasePath,
    logLevel: parsed.logLevel,
  };
}
