import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config/config.js";


describe("loadConfig", () => {
  it("uses the documented .finish data paths", () => {
    const config = loadConfig({ workspacePath: "/tmp/finish-project" });
    expect(config.dataDirectory).toBe(resolve("/tmp/finish-project/.finish"));
    expect(config.databasePath).toBe(resolve("/tmp/finish-project/.finish/finish.db"));
  });

  it("preserves the SQLite in-memory database marker", () => {
    const config = loadConfig({
      workspacePath: "/tmp/finish-project",
      databasePath: ":memory:",
    });
    expect(config.databasePath).toBe(":memory:");
  });
});
