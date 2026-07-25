import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import BetterSqlite3 from "better-sqlite3";
import { drizzle, type BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import type { AppConfig } from "../config/config.js";
import * as schema from "./schema.js";
import { runMigrations } from "./migrations.js";

export interface DatabaseHandle {
  sqlite: BetterSqlite3.Database;
  db: BetterSQLite3Database<typeof schema>;
  close(): void;
}

export function openDatabase(config: Pick<AppConfig, "databasePath">): DatabaseHandle {
  if (config.databasePath !== ":memory:") {
    mkdirSync(dirname(config.databasePath), { recursive: true });
  }
  const sqlite = new BetterSqlite3(config.databasePath);
  sqlite.pragma("foreign_keys = ON");
  sqlite.pragma("journal_mode = WAL");
  runMigrations(sqlite);

  return {
    sqlite,
    db: drizzle(sqlite, { schema }),
    close: () => sqlite.close(),
  };
}
