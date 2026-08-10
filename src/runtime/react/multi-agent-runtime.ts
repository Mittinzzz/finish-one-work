import { randomUUID } from "node:crypto";
import type { RoleRegistry } from "../../agent/roles/registry.js";
import type { RunnableRoleId } from "../../agent/roles/types.js";
import type { ToolRegistry } from "../../tools/registry/tool-registry.js";
import type { ToolRiskLevel } from "../../tools/registry/types.js";
import { DeterministicRoleRouter, type RoleRoutingResult } from "../../core/routing/role-router.js";
import type { InternalModelMessage, ModelProviderId } from "../model/types.js";
import type { AgentEvent, ReActRunInput, TurnDecision } from "./types.js";

export type TerminalAgentEvent = Extract<
  AgentEvent,
  { type: "RESULT" | "ASK_USER" | "STOPPED" }
>;

type DelegationPayload = Extract<
  TurnDecision,
  { decision: "REQUEST_DELEGATION" }
>["payload"];

export interface WriteAuthorizationRequest {
  objective: string;
  parentRoleId: RunnableRoleId;
}

export interface AgentNode {
  instanceId: string;
  parentInstanceId: string | null;
  roleId: RunnableRoleId;
  depth: number;
  objective: string;
}

export interface AgentOutcome {
  agent: AgentNode;
  finalEvent: TerminalAgentEvent;
  summary: string;
}

export type MultiAgentEvent =
  | { type: "AGENT_STARTED"; agent: AgentNode }
  | { type: "AGENT_EVENT"; agent: AgentNode; event: AgentEvent }
  | {
      type: "ROLE_ROUTED";
      parent: AgentNode;
      child: AgentNode;
      reason: string;
      source: RoleRoutingResult["source"];
    }
  | {
      type: "ROUTING_REJECTED";
      parent: AgentNode;
      objective: string;
      reason: string;
    }
  | { type: "AGENT_FINISHED"; agent: AgentNode; outcome: AgentOutcome };

export interface MultiAgentRunInput {
  taskId: string;
  objective: string;
  workspacePath: string;
  providerId: ModelProviderId;
  model: string;
  allowedTools: readonly string[];
  allowWrite: boolean;
  requestWriteAuthorization?: (
    request: WriteAuthorizationRequest,
  ) => boolean | Promise<boolean>;
  maxTurns: number;
  maxModelCalls: number;
  maxWallTimeMinutes: number;
  messages?: readonly InternalModelMessage[];
}

export interface ReActRunner {
  run(input: ReActRunInput): AsyncIterable<AgentEvent>;
  checkpoint?(instanceId: string): { messages: readonly InternalModelMessage[] } | null;
}

export type MultiAgentEventHandler = (
  event: MultiAgentEvent,
) => void | Promise<void>;

interface RunState {
  turns: number;
  modelCalls: number;
  startedAt: number;
  activeAgents: AgentNode[];
  writeAuthorized: boolean;
  writeAuthorizationResolved: boolean;
}

interface DispatchResult {
  child: AgentNode;
  route: RoleRoutingResult;
}

function objectiveFingerprint(objective: string): string {
  return objective.replaceAll(/\s+/gu, " ").trim().toLowerCase();
}

function terminalSummary(event: TerminalAgentEvent): string {
  if (event.type === "RESULT") return event.payload.summary;
  if (event.type === "ASK_USER") return `需要用户回答：${event.question}`;
  return `已停止：${event.reason}`;
}

function stopped(turn: number, reason: string): TerminalAgentEvent {
  return { type: "STOPPED", turn: Math.max(0, turn), reason, status: "BLOCKED" };
}

function isRunTerminalEvent(
  event: AgentEvent,
): event is TerminalAgentEvent | Extract<AgentEvent, { type: "DELEGATION_REQUESTED" }> {
  return (
    event.type === "RESULT" ||
    event.type === "ASK_USER" ||
    event.type === "STOPPED" ||
    event.type === "DELEGATION_REQUESTED"
  );
}

function childResultMessage(outcome: AgentOutcome): InternalModelMessage {
  const final = outcome.finalEvent;
  const result = final.type === "RESULT"
    ? {
        status: "COMPLETED",
        summary: final.payload.summary,
        evidence: final.payload.evidence,
        remainingRisks: final.payload.remainingRisks,
      }
    : final.type === "ASK_USER"
      ? { status: "WAITING_USER", question: final.question }
      : { status: final.status, reason: final.reason };
  return {
    role: "user",
    content: JSON.stringify({
      type: "CHILD_AGENT_RESULT",
      childInstanceId: outcome.agent.instanceId,
      childRole: outcome.agent.roleId,
      objective: outcome.agent.objective,
      result,
      instruction: "吸收子 Agent 的证据并选择下一步；不要无理由重复相同委派。",
    }),
    toolCalls: [],
  };
}

function delegationDecisionMessage(payload: DelegationPayload): InternalModelMessage {
  return {
    role: "assistant",
    content: JSON.stringify({
      decision: "REQUEST_DELEGATION",
      payload,
    }),
    toolCalls: [],
  };
}

function routingFailureMessage(
  payload: DelegationPayload,
  reason: string,
): InternalModelMessage {
  return {
    role: "user",
    content: JSON.stringify({
      type: "DELEGATION_REJECTED",
      objective: payload.objective,
      reason,
      instruction: "根据拒绝原因缩小目标、选择其他策略、直接返回已有结果，或询问用户。",
    }),
    toolCalls: [],
  };
}

function isVerification(payload: DelegationPayload): boolean {
  return payload.hasCandidateArtifact === true;
}

function routedCapabilities(payload: DelegationPayload): string[] {
  if (isVerification(payload)) return ["verify"];
  if (payload.requiresWrite) return ["edit"];
  return ["inspect"];
}

export class MultiAgentRuntime {
  readonly #router: DeterministicRoleRouter;

  public constructor(
    private readonly react: ReActRunner,
    private readonly roles: RoleRegistry,
    private readonly tools: ToolRegistry,
  ) {
    this.#router = new DeterministicRoleRouter(roles);
  }

  public async run(
    input: MultiAgentRunInput,
    onEvent: MultiAgentEventHandler = () => undefined,
  ): Promise<AgentOutcome> {
    const root: AgentNode = {
      instanceId: randomUUID(),
      parentInstanceId: null,
      roleId: "orchestrator",
      depth: 0,
      objective: input.objective,
    };
    const state: RunState = {
      turns: 0,
      modelCalls: 0,
      startedAt: Date.now(),
      activeAgents: [],
      writeAuthorized: input.allowWrite,
      writeAuthorizationResolved: input.allowWrite,
    };
    return this.#executeAgent(root, [...(input.messages ?? [])], input, state, onEvent);
  }

  async #executeAgent(
    agent: AgentNode,
    initialMessages: InternalModelMessage[],
    input: MultiAgentRunInput,
    state: RunState,
    onEvent: MultiAgentEventHandler,
  ): Promise<AgentOutcome> {
    await onEvent({ type: "AGENT_STARTED", agent });
    state.activeAgents.push(agent);
    const role = this.roles.get(agent.roleId);
    const messages = [...initialMessages];
    const completedDelegations = new Set<string>();
    let childCount = 0;
    let rejectedDelegations = 0;
    let outcome: AgentOutcome | null = null;

    try {
      while (!outcome) {
        const remainingTurns = input.maxTurns - state.turns;
        const remainingModelCalls = input.maxModelCalls - state.modelCalls;
        const remainingMinutes = input.maxWallTimeMinutes -
          (Date.now() - state.startedAt) / 60_000;
        if (remainingTurns <= 0 || remainingModelCalls <= 0 || remainingMinutes <= 0) {
          const limits = [
            remainingTurns <= 0 ? "turns" : null,
            remainingModelCalls <= 0 ? "model calls" : null,
            remainingMinutes <= 0 ? "wall time" : null,
          ].filter((item): item is string => item !== null);
          const finalEvent = stopped(state.turns, `multi-agent budget exhausted: ${limits.join(", ")}`);
          await onEvent({ type: "AGENT_EVENT", agent, event: finalEvent });
          outcome = { agent, finalEvent, summary: terminalSummary(finalEvent) };
          break;
        }

        const allowedRiskLevels: ToolRiskLevel[] = state.writeAuthorized
          ? ["read", "write", "external"]
          : ["read", "external"];
        const allowedTools = role.tools.filter((toolName) => {
          if (!input.allowedTools.includes(toolName)) return false;
          const tool = this.tools.get(toolName);
          return tool.modelCallable !== false && allowedRiskLevels.includes(tool.riskLevel);
        });
        let terminalEvent: AgentEvent | null = null;
        for await (const event of this.react.run({
          taskId: input.taskId,
          instanceId: agent.instanceId,
          iterationId: randomUUID(),
          roleId: agent.roleId,
          objective: agent.objective,
          workspacePath: input.workspacePath,
          providerId: input.providerId,
          model: input.model,
          allowedTools,
          allowedRiskLevels,
          maxTurns: Math.max(1, Math.min(role.runtime.maxTurns, remainingTurns)),
          maxToolCalls: role.runtime.maxToolCalls,
          maxModelCalls: Math.max(1, remainingModelCalls),
          messages,
        })) {
          if (event.type === "TURN_STARTED") state.turns += 1;
          if (event.type === "MODEL_FINISHED") state.modelCalls += 1;
          if (event.type === "DECISION" && event.repaired) state.modelCalls += 1;
          await onEvent({ type: "AGENT_EVENT", agent, event });
          if (isRunTerminalEvent(event)) terminalEvent = event;
        }
        const checkpoint = this.react.checkpoint?.(agent.instanceId) ?? null;
        if (checkpoint) {
          messages.splice(0, messages.length, ...checkpoint.messages.slice(1));
        }

        if (!terminalEvent) {
          const finalEvent = stopped(state.turns, "agent run ended without a terminal event");
          await onEvent({ type: "AGENT_EVENT", agent, event: finalEvent });
          outcome = { agent, finalEvent, summary: terminalSummary(finalEvent) };
          break;
        }
        if (terminalEvent.type !== "DELEGATION_REQUESTED") {
          outcome = {
            agent,
            finalEvent: terminalEvent,
            summary: terminalSummary(terminalEvent),
          };
          break;
        }

        const payload = terminalEvent.payload;
        const delegationKey = `${objectiveFingerprint(payload.objective)}:${routedCapabilities(payload).join(",")}`;
        if (completedDelegations.has(delegationKey)) {
          const reason = "相同目标和角色类型已经完成，拒绝重复委派";
          await onEvent({
            type: "ROUTING_REJECTED",
            parent: agent,
            objective: payload.objective,
            reason,
          });
          if (!checkpoint) messages.push(delegationDecisionMessage(payload));
          messages.push(routingFailureMessage(payload, reason));
          rejectedDelegations += 1;
          if (rejectedDelegations >= 2) {
            const finalEvent = stopped(state.turns, "repeated delegation made no progress");
            await onEvent({ type: "AGENT_EVENT", agent, event: finalEvent });
            outcome = { agent, finalEvent, summary: terminalSummary(finalEvent) };
          }
          continue;
        }

        const dispatch = await this.#routeChild(
          agent,
          payload,
          childCount,
          input,
          state,
          onEvent,
        );
        if (!dispatch) {
          const reason = payload.requiresWrite && !state.writeAuthorized
            ? "本轮没有获得写入授权"
            : "没有满足能力、权限、深度和预算约束的子角色";
          if (!checkpoint) messages.push(delegationDecisionMessage(payload));
          messages.push(routingFailureMessage(payload, reason));
          rejectedDelegations += 1;
          if (rejectedDelegations >= 2) {
            const finalEvent = stopped(state.turns, "delegation was rejected repeatedly");
            await onEvent({ type: "AGENT_EVENT", agent, event: finalEvent });
            outcome = { agent, finalEvent, summary: terminalSummary(finalEvent) };
          }
          continue;
        }

        completedDelegations.add(delegationKey);
        childCount += 1;
        rejectedDelegations = 0;
        const childOutcome = await this.#executeAgent(
          dispatch.child,
          [],
          input,
          state,
          onEvent,
        );
        if (!checkpoint) messages.push(delegationDecisionMessage(payload));
        messages.push(childResultMessage(childOutcome));

        if (childOutcome.finalEvent.type === "ASK_USER") {
          outcome = { agent, finalEvent: childOutcome.finalEvent, summary: childOutcome.summary };
          break;
        }

        if (
          agent.roleId === "orchestrator" &&
          dispatch.child.roleId === "worker" &&
          childOutcome.finalEvent.type === "RESULT"
        ) {
          const verificationPayload: DelegationPayload = {
            objective: [
              "独立验证 Worker 的候选产物是否满足原始目标。",
              `原始目标：${input.objective}`,
              `Worker 结果：${childOutcome.finalEvent.payload.summary}`,
              "检查实际差异并运行适用的测试、类型检查或 lint；不要继承 Worker 的结论。",
            ].join("\n"),
            requiredCapabilities: ["verify"],
            requiresWrite: false,
            hasCandidateArtifact: true,
            expectedOutput: ["独立验证结论", "测试或差异证据", "未通过项"],
          };
          const verification = await this.#routeChild(
            agent,
            verificationPayload,
            childCount,
            input,
            state,
            onEvent,
          );
          if (verification) {
            childCount += 1;
            const verificationOutcome = await this.#executeAgent(
              verification.child,
              [],
              input,
              state,
              onEvent,
            );
            messages.push(childResultMessage(verificationOutcome));
            if (verificationOutcome.finalEvent.type === "ASK_USER") {
              outcome = {
                agent,
                finalEvent: verificationOutcome.finalEvent,
                summary: verificationOutcome.summary,
              };
            }
          }
        }
      }
    } finally {
      const activeIndex = state.activeAgents.findIndex(
        (item) => item.instanceId === agent.instanceId,
      );
      if (activeIndex >= 0) state.activeAgents.splice(activeIndex, 1);
    }

    const finalOutcome = outcome ?? {
      agent,
      finalEvent: stopped(state.turns, "agent stopped unexpectedly"),
      summary: "agent stopped unexpectedly",
    };
    await onEvent({ type: "AGENT_FINISHED", agent, outcome: finalOutcome });
    return finalOutcome;
  }

  async #routeChild(
    parent: AgentNode,
    payload: DelegationPayload,
    childCount: number,
    input: MultiAgentRunInput,
    state: RunState,
    onEvent: MultiAgentEventHandler,
  ): Promise<DispatchResult | null> {
    if (payload.requiresWrite && !state.writeAuthorized) {
      if (!state.writeAuthorizationResolved) {
        state.writeAuthorizationResolved = true;
        state.writeAuthorized = input.requestWriteAuthorization
          ? await input.requestWriteAuthorization({
              objective: payload.objective,
              parentRoleId: parent.roleId,
            })
          : false;
      }
      if (!state.writeAuthorized) {
        await onEvent({
          type: "ROUTING_REJECTED",
          parent,
          objective: payload.objective,
          reason: "子任务需要写入，但本轮未获得写入授权",
        });
        return null;
      }
    }
    const parentRole = this.roles.get(parent.roleId);
    const remainingMinutes = Math.max(
      0,
      input.maxWallTimeMinutes - (Date.now() - state.startedAt) / 60_000,
    );
    const verification = isVerification(payload);
    const route = this.#router.route({
      context: {
        taskId: input.taskId,
        taskStatus: "RUNNING",
        parentInstanceId: parent.instanceId,
        parentRoleId: parent.roleId,
        localObjective: payload.objective,
        requiredCapabilities: routedCapabilities(payload),
        requiresWrite: payload.requiresWrite,
        unknowns: payload.requiresWrite || verification ? [] : [payload.objective],
        hasCandidateArtifact: verification,
        verificationStatus: "NOT_RUN",
        progressStatus: "PROGRESSING",
        depth: parent.depth,
        ancestorRoles: state.activeAgents.map((item) => item.roleId),
        objectiveFingerprint: objectiveFingerprint(payload.objective),
        remainingBudget: {
          remainingTurns: Math.max(0, input.maxTurns - state.turns),
          remainingModelCalls: Math.max(0, input.maxModelCalls - state.modelCalls),
          remainingMinutes,
          remainingCostUsd: null,
          remainingChildren: Math.max(0, parentRole.delegation.maxChildren - childCount),
        },
        heldResources: [],
      },
      taskAllowedTools: input.allowedTools,
      parentAllowedTools: input.allowedTools,
      taskMaxDepth: this.roles.get("orchestrator").delegation.maxDepth,
      activeRoleObjectives: state.activeAgents.map((item) => ({
        roleId: item.roleId,
        objectiveFingerprint: objectiveFingerprint(item.objective),
      })),
      activeChildren: 0,
      totalChildren: childCount,
      hasWriteIsolation: true,
    });
    if (route.action !== "DISPATCH" || !route.selection) {
      await onEvent({
        type: "ROUTING_REJECTED",
        parent,
        objective: payload.objective,
        reason: `${route.action}: ${route.reason}`,
      });
      return null;
    }
    const child: AgentNode = {
      instanceId: randomUUID(),
      parentInstanceId: parent.instanceId,
      roleId: route.selection.roleId,
      depth: parent.depth + 1,
      objective: route.selection.objective,
    };
    await onEvent({
      type: "ROLE_ROUTED",
      parent,
      child,
      reason: route.reason,
      source: route.source,
    });
    return { child, route };
  }
}