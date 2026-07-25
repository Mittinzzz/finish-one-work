import type { AgentRoleDefinition, RunnableRoleId } from "../agent/roles/types.js";
import type { RoleRegistry } from "../agent/roles/registry.js";
import { FinishError } from "../shared/errors.js";
import {
  RoleSelectionSchema,
  type RequestedRoleBudget,
  type RoleSelection,
  type RoutingContext,
} from "../core/routing/schemas.js";

export class RoleSelectionPolicyError extends FinishError {
  public constructor(message: string) {
    super(message, "ROLE_SELECTION_REJECTED");
  }
}

export interface ValidatedRoleSelection extends RoleSelection {
  role: AgentRoleDefinition;
  allowedTools: readonly string[];
}

function assertBudgetWithinLimit(
  requested: RequestedRoleBudget,
  context: RoutingContext,
  role: AgentRoleDefinition,
): void {
  if (requested.maxTurns > context.remainingBudget.remainingTurns) {
    throw new RoleSelectionPolicyError("requested turns exceed remaining task budget");
  }
  if (requested.maxTurns > role.runtime.maxTurns) {
    throw new RoleSelectionPolicyError("requested turns exceed role runtime limit");
  }
  if (requested.maxMinutes > context.remainingBudget.remainingMinutes) {
    throw new RoleSelectionPolicyError("requested minutes exceed remaining task budget");
  }
  if (requested.maxChildren > context.remainingBudget.remainingChildren) {
    throw new RoleSelectionPolicyError("requested children exceed remaining task budget");
  }
  if (requested.maxChildren > role.delegation.maxChildren) {
    throw new RoleSelectionPolicyError("requested children exceed role delegation limit");
  }
}

function assertParentCanDelegate(
  parentRoleId: RunnableRoleId | null,
  targetRoleId: RunnableRoleId,
  registry: RoleRegistry,
): void {
  if (parentRoleId === null) {
    return;
  }
  const parent = registry.get(parentRoleId);
  if (!parent.delegation.enabled || !parent.delegation.allowedRoles.includes(targetRoleId)) {
    throw new RoleSelectionPolicyError(
      `${parentRoleId} cannot delegate to ${targetRoleId}`,
    );
  }
}

export function validateRoleSelection(
  input: unknown,
  context: RoutingContext,
  candidates: readonly RunnableRoleId[],
  registry: RoleRegistry,
  taskAllowedTools: readonly string[],
  parentAllowedTools: readonly string[],
): ValidatedRoleSelection {
  const selection = RoleSelectionSchema.parse(input);
  if (!candidates.includes(selection.roleId)) {
    throw new RoleSelectionPolicyError(`${selection.roleId} is not a routing candidate`);
  }
  const role = registry.get(selection.roleId);
  assertParentCanDelegate(context.parentRoleId, selection.roleId, registry);

  if (context.depth + 1 > 2) {
    throw new RoleSelectionPolicyError("delegation depth exceeds MVP limit");
  }
  assertBudgetWithinLimit(selection.requestedBudget, context, role);

  const allowedToolIntersection = role.tools.filter(
    (tool) => taskAllowedTools.includes(tool) && parentAllowedTools.includes(tool),
  );
  const disallowedRequestedTools = selection.requestedTools.filter(
    (tool) => !allowedToolIntersection.includes(tool),
  );
  if (disallowedRequestedTools.length > 0) {
    throw new RoleSelectionPolicyError(
      `requested tools exceed allowed intersection: ${disallowedRequestedTools.join(", ")}`,
    );
  }

  if (selection.roleId === "worker" && selection.confidence < 0.6) {
    throw new RoleSelectionPolicyError("worker selection confidence is below 0.6");
  }

  return { ...selection, role, allowedTools: selection.requestedTools };
}
