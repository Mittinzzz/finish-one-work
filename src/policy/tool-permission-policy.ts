import type { RoleRegistry } from "../agent/roles/registry.js";
import { FinishError } from "../shared/errors.js";
import type { ToolRegistry } from "../tools/registry/tool-registry.js";
import type { ToolRiskLevel } from "../tools/registry/types.js";
import type { RunnableRoleId } from "../agent/roles/types.js";

export class ToolPermissionError extends FinishError {
  public constructor(message: string) {
    super(message, "TOOL_PERMISSION_REJECTED");
  }
}

export interface ToolPermissionContext {
  roleId: RunnableRoleId;
  allowedTools: readonly string[];
  allowedRiskLevels: readonly ToolRiskLevel[];
}

export class ToolPermissionPolicy {
  public constructor(
    private readonly roles: RoleRegistry,
    private readonly tools: ToolRegistry,
  ) {}

  public assertAllowed(toolName: string, context: ToolPermissionContext): void {
    const role = this.roles.get(context.roleId);
    if (!role.tools.includes(toolName)) {
      throw new ToolPermissionError(`${context.roleId} role does not allow ${toolName}`);
    }
    if (!context.allowedTools.includes(toolName)) {
      throw new ToolPermissionError(`${toolName} was not granted to this agent instance`);
    }
    const tool = this.tools.get(toolName);
    if (tool.modelCallable === false) {
      throw new ToolPermissionError(`${toolName} is reserved for deterministic system use`);
    }
    if (!context.allowedRiskLevels.includes(tool.riskLevel)) {
      throw new ToolPermissionError(
        `${toolName} risk level ${tool.riskLevel} is not authorized`,
      );
    }
  }
}
