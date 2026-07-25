import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type BetterSqlite3 from "better-sqlite3";

function defaultMigrationsDirectory(): string {
  return resolve(import.meta.dirname, "../../migrations");
}

export function runMigrations(
  sqlite: BetterSqlite3.Database,
  migrationsDirectory = defaultMigrationsDirectory(),
): void {
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS finish_migrations (
      name TEXT PRIMARY KEY NOT NULL,
      applied_at TEXT NOT NULL
    );
  `);

  const applied = new Set(
    sqlite
      .prepare("SELECT name FROM finish_migrations ORDER BY name")
      .all()
      .map((row) => (row as { name: string }).name),
  );
  const files = readdirSync(migrationsDirectory)
    .filter((file) => file.endsWith(".sql"))
    .sort();
  const apply = sqlite.transaction((name: string, sql: string) => {
    sqlite.exec(sql);
    sqlite
      .prepare("INSERT INTO finish_migrations (name, applied_at) VALUES (?, ?)")
      .run(name, new Date().toISOString());
  });

  for (const file of files) {
    if (!applied.has(file)) {
      apply(file, readFileSync(resolve(migrationsDirectory, file), "utf8"));
    }
  }
}
