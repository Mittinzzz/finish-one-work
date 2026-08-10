import { describe, expect, it } from "vitest";
import { RoleRegistry } from "../src/agent/roles/registry.js";
import { AgentRoleDefinitionSchema } from "../src/agent/roles/types.js";


describe("RoleRegistry", () => {
  it("registers the four runnable MVP roles", () => {
    const registry = new RoleRegistry();
    expect(registry.list().map((role) => role.id).sort()).toEqual([
      "explorer",
      "orchestrator",
      "verifier",
      "worker",
    ]);
  });

  it("exposes role version, tools and delegation policy", () => {
    const registry = new RoleRegistry();
    const worker = registry.get("worker");
    expect(worker.version).toBe("1.0.0");
    expect(worker.tools).toContain("fs.edit");
    expect(worker.delegation.allowedRoles).toEqual(["explorer"]);
    expect(registry.get("explorer").tools).toContain("web.search");
    expect(registry.get("explorer").tools).toContain("web.fetch");
    expect(registry.get("verifier").tools).toContain("web.fetch");
    expect(registry.get("verifier").delegation.allowedRoles).toEqual(["explorer"]);
  });

  it("rejects duplicate and invalid role definitions", () => {
    const registry = new RoleRegistry();
    expect(() => registry.register(registry.get("worker"))).toThrow(
      "Role already registered: worker",
    );

    expect(() =>
      AgentRoleDefinitionSchema.parse({
        ...registry.get("verifier"),
        delegation: {
          ...registry.get("verifier").delegation,
          enabled: false,
          allowedRoles: ["worker"],
        },
      }),
    ).toThrow("disabled delegation cannot allow child roles");
  });
});
