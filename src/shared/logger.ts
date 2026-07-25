import pino, { type Logger } from "pino";
import type { AppConfig } from "../config/config.js";

export function createLogger(config: Pick<AppConfig, "logLevel">): Logger {
  return pino({
    name: "finish-one-thing",
    level: config.logLevel,
    base: null,
    redact: {
      paths: [
        "apiKey",
        "*.apiKey",
        "authorization",
        "*.authorization",
        "headers.authorization",
      ],
      censor: "[REDACTED]",
    },
  });
}
