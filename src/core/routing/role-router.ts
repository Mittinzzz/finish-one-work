import type { RunnableRoleId } from "../../agent/roles/types.js";
import type { RoleRegistry } from "../../agent/roles/registry.js";
import { validateRoleSelection, type ValidatedRoleSelection } from "../../policy/role-selection-policy.js";
import type { RoutingContext } from "./schemas.js";

export type RoutingAction =
  | "USE_SELF"
  | "DISPATCH"
  | "ESCALATE"
  | "WAIT"
  | "ASK_USER"
  | "REPLAN"
  | "BLOCKED"
  | "STOP";

export type RoutingSource =
  | "DETERMINISTIC_RULE"
  | "SINGLE_CANDIDATE"
  | "MODEL"
  | "SAFE_FALLBACK";

export type CandidateRejectionCode =
  | "CAPABILITY_MISMATCH"
  | "ROLE_NOT_ALLOWED"
  | "DEPTH_EXCEEDED"
  | "CHILD_LIMIT_EXCEEDED"
  | "TOOL_NOT_ALLOWED"
  | "BUDGET_INSUFFICIENT"
  | "OBJECTIVE_CYCLE"
  | "RESOURCE_CONFLICT";

export interface CandidateRejection {
  roleId: RunnableRoleId;
  code: CandidateRejectionCode;
  reason: string;
}

export interface ActiveRoleObjective {
  roleId: RunnableRoleId;
  objectiveFingerprint: string;
}

export interface RoleRoutingRequest {
  context: RoutingContext;
  taskAllowedTools: readonly string[];
  parentAllowedTools: readonly string[];
  requiredTools?: readonly string[];
  rootAllowedRoles?: readonly RunnableRoleId[];
  taskMaxDepth?: number;
  activeRoleObjectives?: readonly ActiveRoleObjective[];
  requestedResources?: readonly string[];
  hasWriteIsolation?: boolean;
  activeChildren?: number;
  totalChildren?: number;
}

export interface RoleRoutingResult {
  action: RoutingAction;
  source: RoutingSource;
  selection?: ValidatedRoleSelection;
  candidates: readonly RunnableRoleId[];
  rejectedCandidates: readonly CandidateRejection[];
  reason: string;
  mode?: "recovery";
}

interface ForcedRoute {
  action: RoutingAction;
  roleId?: RunnableRoleId;
  reason: string;
  mode?: "recovery";
}

const DEFAULT_ROOT_ROLES: readonly RunnableRoleId[] = ["explorer", "worker", "verifier"];

function hasRoutingBudget(context: RoutingContext): boolean {
  return context.remainingBudget.remainingTurns > 0 && context.remainingBudget.remainingMinutes > 0;
}

function parentAllows(
  roleId: RunnableRoleId,
  context: RoutingContext,
  registry: RoleRegistry,
  rootAllowedRoles: readonly RunnableRoleId[],
): boolean {
  if (context.parentRoleId === null) {
    return rootAllowedRoles.includes(roleId);
  }
  const parent = registry.get(context.parentRoleId);
  return parent.delegation.enabled && parent.delegation.allowedRoles.includes(roleId);
}

function forcedRoute(
  context: RoutingContext,
  registry: RoleRegistry,
  rootAllowedRoles: readonly RunnableRoleId[],
): ForcedRoute | null {
  if (["COMPLETED", "FAILED", "CANCELLED"].includes(context.taskStatus)) {
    return { action: "STOP", reason: `task is ${context.taskStatus}` };
  }
  if (context.taskStatus === "PAUSED" || context.taskStatus === "WAITING_USER") {
    return { action: "WAIT", reason: `task is ${context.taskStatus}` };
  }
  if (!hasRoutingBudget(context)) {
    return { action: "ASK_USER", reason: "task budget is insufficient" };
  }
  if (context.progressStatus === "STALLED") {
    return context.parentRoleId === null
      ? {
          action: "USE_SELF",
          roleId: "orchestrator",
          reason: "root orchestrator entered recovery mode",
          mode: "recovery",
        }
      : { action: "ESCALATE", reason: "stalled child must escalate to root" };
  }
  if (context.hasCandidateArtifact && context.verificationStatus === "NOT_RUN") {
    return parentAllows("verifier", context, registry, rootAllowedRoles)
      ? { action: "DISPATCH", roleId: "verifier", reason: "candidate artifact requires verification" }
      : { action: "ESCALATE", reason: "parent cannot dispatch verifier" };
  }
  if (context.unknowns.length > 0 && !context.requiresWrite) {
    return { action: "DISPATCH", roleId: "explorer", reason: "blocking unknowns require exploration" };
  }
  if (context.requiresWrite && context.unknowns.length === 0) {
    return parentAllows("worker", context, registry, rootAllowedRoles)
      ? { action: "DISPATCH", roleId: "worker", reason: "write scope and failure difference are clear" }
      : { action: "ESCALATE", reason: "parent cannot dispatch worker" };
  }
  return null;
}

function roleNeedsWrite(roleId: RunnableRoleId): boolean {
  return roleId === "worker";
}

export class DeterministicRoleRouter {
  public constructor(private readonly registry: RoleRegistry) {}

  public route(request: RoleRoutingRequest): RoleRoutingResult {
    const context = request.context;
    const rootAllowedRoles = request.rootAllowedRoles ?? DEFAULT_ROOT_ROLES;
    const forced = forcedRoute(context, this.registry, rootAllowedRoles);
    if (forced && forced.action !== "DISPATCH") {
      return {
        action: forced.action,
        source: "DETERMINISTIC_RULE",
        candidates: [],
        rejectedCandidates: [],
        reason: forced.reason,
        ...(forced.mode ? { mode: forced.mode } : {}),
      };
    }

    const targetRoles = forced?.roleId
      ? [forced.roleId]
      : this.registry
          .list()
          .map((role) => role.id)
          .filter((roleId) => roleId !== "orchestrator");
    const candidates: RunnableRoleId[] = [];
    const rejectedCandidates: CandidateRejection[] = [];

    for (const roleId of targetRoles) {
      const role = this.registry.get(roleId);
      const reject = (code: CandidateRejectionCode, reason: string): void => {
        rejectedCandidates.push({ roleId, code, reason });
      };
      if (!context.requiredCapabilities.every((item) => role.capabilities.includes(item))) {
        reject("CAPABILITY_MISMATCH", "role does not provide every required capability");
        continue;
      }
      if (!parentAllows(roleId, context, this.registry, rootAllowedRoles)) {
        reject("ROLE_NOT_ALLOWED", "parent delegation policy does not allow role");
        continue;
      }
      const parentMaxDepth =
        context.parentRoleId === null
          ? (request.taskMaxDepth ?? 2)
          : this.registry.get(context.parentRoleId).delegation.maxDepth;
      if (context.depth + 1 > Math.min(request.taskMaxDepth ?? 2, parentMaxDepth)) {
        reject("DEPTH_EXCEEDED", "delegation depth exceeds policy limit");
        continue;
      }
      const parent = context.parentRoleId ? this.registry.get(context.parentRoleId) : null;
      if (
        parent &&
        ((request.activeChildren ?? 0) >= parent.delegation.maxParallelChildren ||
          (request.totalChildren ?? 0) >= parent.delegation.maxChildren)
      ) {
        reject("CHILD_LIMIT_EXCEEDED", "parent child count or concurrency limit reached");
        continue;
      }
      const allowedTools = role.tools.filter(
        (tool) => request.taskAllowedTools.includes(tool) && request.parentAllowedTools.includes(tool),
      );
      const missingTools = (request.requiredTools ?? []).filter(
        (tool) => !allowedTools.includes(tool),
      );
      if (missingTools.length > 0) {
        reject("TOOL_NOT_ALLOWED", `required action tools are unavailable: ${missingTools.join(", ")}`);
        continue;
      }
      if (!hasRoutingBudget(context) || context.remainingBudget.remainingChildren <= 0) {
        reject("BUDGET_INSUFFICIENT", "remaining task budget cannot fund another role");
        continue;
      }
      if (
        (request.activeRoleObjectives ?? []).some(
          (item) =>
            item.roleId === roleId && item.objectiveFingerprint === context.objectiveFingerprint,
        )
      ) {
        reject("OBJECTIVE_CYCLE", "same role and objective are active in ancestor chain");
        continue;
      }
      const hasConflict = (request.requestedResources ?? []).some((resource) =>
        context.heldResources.includes(resource),
      );
      if (roleNeedsWrite(roleId) && hasConflict && request.hasWriteIsolation !== true) {
        reject("RESOURCE_CONFLICT", "write resource is already held without isolation");
        continue;
      }
      candidates.push(roleId);
    }

    if (candidates.length === 0) {
      const budgetRejected = rejectedCandidates.some(
        (item) => item.code === "BUDGET_INSUFFICIENT",
      );
      const policyBlocked = rejectedCandidates.some((item) =>
        [
          "ROLE_NOT_ALLOWED",
          "DEPTH_EXCEEDED",
          "CHILD_LIMIT_EXCEEDED",
          "TOOL_NOT_ALLOWED",
          "OBJECTIVE_CYCLE",
          "RESOURCE_CONFLICT",
        ].includes(item.code),
      );
      return {
        action: budgetRejected ? "ASK_USER" : policyBlocked ? "BLOCKED" : "REPLAN",
        source: "SAFE_FALLBACK",
        candidates,
        rejectedCandidates,
        reason: budgetRejected
          ? "no candidate fits the remaining budget"
          : policyBlocked
            ? "all candidates were rejected by policy"
            : "no role provides the required capabilities",
      };
    }

    if (candidates.length > 1) {
      return {
        action: "REPLAN",
        source: "SAFE_FALLBACK",
        candidates,
        rejectedCandidates,
        reason: "multiple legal candidates require semantic selection in M2",
      };
    }

    const roleId = candidates[0];
    if (!roleId) {
      throw new Error("single routing candidate is unexpectedly missing");
    }
    const role = this.registry.get(roleId);
    const maxTurns = Math.max(1, Math.min(8, role.runtime.maxTurns, context.remainingBudget.remainingTurns));
    const maxMinutes = Math.max(0.01, Math.min(10, context.remainingBudget.remainingMinutes));
    const maxChildren = Math.min(
      role.delegation.maxChildren,
      context.remainingBudget.remainingChildren,
    );
    const requestedTools = (request.requiredTools ?? []).filter(
      (tool) => role.tools.includes(tool),
    );
    const selection = validateRoleSelection(
      {
        decision: "DISPATCH_AGENT",
        roleId,
        objective: context.localObjective,
        reason: forced?.reason ?? "only legal routing candidate",
        expectedOutput: ["结构化结果", "可复查证据"],
        requestedBudget: { maxTurns, maxMinutes, maxChildren },
        confidence: 1,
        requestedTools,
      },
      context,
      candidates,
      this.registry,
      request.taskAllowedTools,
      request.parentAllowedTools,
    );
    return {
      action: "DISPATCH",
      source: forced ? "DETERMINISTIC_RULE" : "SINGLE_CANDIDATE",
      selection,
      candidates,
      rejectedCandidates,
      reason: selection.reason,
    };
  }
}
