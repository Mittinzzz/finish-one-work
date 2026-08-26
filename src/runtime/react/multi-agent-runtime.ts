import { createHash, randomUUID } from "node:crypto";
import type { RoleRegistry } from "../../agent/roles/registry.js";
import type { RunnableRoleId } from "../../agent/roles/types.js";
import type { DispatchService } from "../../core/dispatch/dispatch-service.js";
import {
  DispatchRejectedError,
} from "../../core/dispatch/dispatch-service.js";
import {
  objectiveFingerprint,
  type AgentInstance,
  type AgentInstanceResult,
  type CriterionStatus,
} from "../../core/dispatch/types.js";
import type { CompletionContract } from "../../core/task/completion-contract.js";
import type { TaskVerificationResult } from "../../core/verifier/command-verifier.js";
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

export interface CriterionAssessment {
  criterionId: string;
  required: boolean;
  status: CriterionStatus;
  summary: string;
  difference: string | null;
  verifiedBy: "COMMAND_VERIFIER" | "AGENT_VERIFIER" | "UNSUPPORTED";
}

export interface AgentCompletionState {
  passed: boolean;
  criteria: readonly CriterionAssessment[];
}

export interface AgentOutcome {
  agent: AgentNode;
  finalEvent: TerminalAgentEvent;
  summary: string;
  completion?: AgentCompletionState;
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
  | { type: "AGENT_FINISHED"; agent: AgentNode; outcome: AgentOutcome }
  | {
      type: "RECOVERY_ENTERED";
      agent: AgentNode;
      reason: string;
    };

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
  completionContract?: CompletionContract;
  verifyCriteria?: (
    contract: CompletionContract,
  ) => Promise<TaskVerificationResult>;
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
  criteriaEvaluated: boolean;
  criteriaPassed: boolean;
  criteria: readonly CriterionAssessment[];
  completionRejections: number;
  fingerprints: string[];
  stalledRounds: number;
  recoveryMode: boolean;
  recoveryExhausted: boolean;
}

interface DispatchResult {
  child: AgentNode;
  route: RoleRoutingResult;
}

const STALL_LIMIT = 3;
const MAX_COMPLETION_REJECTIONS = 2;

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

function completionGateMessage(
  criteria: readonly CriterionAssessment[],
): InternalModelMessage {
  const failed = criteria.filter(
    (item) => item.required && item.status !== "PASSED",
  );
  return {
    role: "user",
    content: JSON.stringify({
      type: "COMPLETION_GATE_REJECTED",
      failedCriteria: failed.map((item) => ({
        id: item.criterionId,
        status: item.status,
        summary: item.summary,
        difference: item.difference,
      })),
      instruction:
        "Completion Contract 尚未全部通过，不得宣告完成；请根据差异继续修复或验证，或说明无法推进的原因。",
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

function progressFingerprint(state: RunState, lastChildSummary: string | null): string {
  const material = JSON.stringify({
    criteria: state.criteria.map((item) => [item.criterionId, item.status]),
    passed: state.criteriaPassed,
    lastChildSummary,
  });
  return createHash("sha256").update(material).digest("hex");
}

export class MultiAgentRuntime {
  readonly #router: DeterministicRoleRouter;

  public constructor(
    private readonly react: ReActRunner,
    private readonly roles: RoleRegistry,
    private readonly tools: ToolRegistry,
    private readonly dispatch: DispatchService,
  ) {
    this.#router = new DeterministicRoleRouter(roles);
  }

  public async run(
    input: MultiAgentRunInput,
    onEvent: MultiAgentEventHandler = () => undefined,
  ): Promise<AgentOutcome> {
    const rootInstance = this.dispatch.createRootInstance({
      taskId: input.taskId,
      objective: input.objective,
      budget: {
        turns: input.maxTurns,
        modelCalls: input.maxModelCalls,
        wallMs: Math.round(input.maxWallTimeMinutes * 60_000),
      },
    });
    const root: AgentNode = {
      instanceId: rootInstance.id,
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
      criteriaEvaluated: false,
      criteriaPassed: false,
      criteria: [],
      completionRejections: 0,
      fingerprints: [],
      stalledRounds: 0,
      recoveryMode: false,
      recoveryExhausted: false,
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
    if (this.dispatch.cancellationRequested(agent.instanceId)) {
      const finalEvent = stopped(state.turns, "实例或根 Task 已取消");
      await onEvent({ type: "AGENT_EVENT", agent, event: finalEvent });
      this.#finishInstance(agent, finalEvent, "CANCELLED");
      const cancelledOutcome: AgentOutcome = {
        agent,
        finalEvent,
        summary: terminalSummary(finalEvent),
      };
      await onEvent({ type: "AGENT_FINISHED", agent, outcome: cancelledOutcome });
      return cancelledOutcome;
    }
    this.dispatch.transition(agent.instanceId, "RUNNING");
    state.activeAgents.push(agent);
    const role = this.roles.get(agent.roleId);
    const messages = [...initialMessages];
    const completedDelegations = new Set<string>();
    let childCount = 0;
    let rejectedDelegations = 0;
    let lastChildSummary: string | null = null;
    let outcome: AgentOutcome | null = null;

    try {
      while (!outcome) {
        if (this.dispatch.cancellationRequested(agent.instanceId)) {
          const finalEvent = stopped(state.turns, "实例或根 Task 已取消");
          await onEvent({ type: "AGENT_EVENT", agent, event: finalEvent });
          this.#finishInstance(agent, finalEvent, "CANCELLED");
          outcome = { agent, finalEvent, summary: terminalSummary(finalEvent) };
          break;
        }

        if (agent.roleId === "orchestrator") {
          if (state.recoveryExhausted) {
            const finalEvent: TerminalAgentEvent = {
              type: "ASK_USER",
              turn: state.turns,
              question:
                "连续多轮没有任何新进展，恢复策略也未产生新证据；请提供新的方向、信息或确认是否放弃。",
            };
            await onEvent({ type: "AGENT_EVENT", agent, event: finalEvent });
            this.#finishInstance(agent, finalEvent, "WAITING_USER");
            outcome = { agent, finalEvent, summary: terminalSummary(finalEvent) };
            break;
          }
          if (state.stalledRounds >= STALL_LIMIT && !state.recoveryMode) {
            state.recoveryMode = true;
            await onEvent({
              type: "RECOVERY_ENTERED",
              agent,
              reason: `连续 ${state.stalledRounds} 轮无新进展，切换恢复模式`,
            });
          }
        }

        const remaining = this.dispatch.remainingBudget(agent.instanceId);
        if (remaining.turns <= 0 || remaining.modelCalls <= 0 || remaining.wallMs <= 0) {
          const finalEvent = stopped(
            state.turns,
            "multi-agent budget exhausted: turns, model calls, wall time",
          );
          await onEvent({ type: "AGENT_EVENT", agent, event: finalEvent });
          this.#finishInstance(agent, finalEvent, "BLOCKED");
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
        const runTurnsBefore = state.turns;
        const runModelCallsBefore = state.modelCalls;
        const runStartedAt = Date.now();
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
          maxTurns: Math.max(1, Math.min(role.runtime.maxTurns, remaining.turns)),
          maxToolCalls: role.runtime.maxToolCalls,
          maxModelCalls: Math.max(1, remaining.modelCalls),
          messages,
          ...(state.recoveryMode && agent.roleId === "orchestrator"
            ? { mode: "recovery" as const }
            : {}),
          shouldAbort: () => this.dispatch.cancellationRequested(agent.instanceId),
        })) {
          if (event.type === "TURN_STARTED") state.turns += 1;
          if (event.type === "MODEL_FINISHED") state.modelCalls += 1;
          if (event.type === "DECISION" && event.repaired) state.modelCalls += 1;
          await onEvent({ type: "AGENT_EVENT", agent, event });
          if (isRunTerminalEvent(event)) terminalEvent = event;
        }
        this.dispatch.consume(agent.instanceId, {
          turns: state.turns - runTurnsBefore,
          modelCalls: state.modelCalls - runModelCallsBefore,
          wallMs: Date.now() - runStartedAt,
        });
        const checkpoint = this.react.checkpoint?.(agent.instanceId) ?? null;
        if (checkpoint) {
          messages.splice(0, messages.length, ...checkpoint.messages.slice(1));
        }

        if (!terminalEvent) {
          const finalEvent = stopped(state.turns, "agent run ended without a terminal event");
          await onEvent({ type: "AGENT_EVENT", agent, event: finalEvent });
          this.#finishInstance(agent, finalEvent, "BLOCKED");
          outcome = { agent, finalEvent, summary: terminalSummary(finalEvent) };
          break;
        }

        if (terminalEvent.type === "STOPPED" && terminalEvent.reason.includes("cancellation")) {
          this.#finishInstance(agent, terminalEvent, "CANCELLED");
          outcome = { agent, finalEvent: terminalEvent, summary: terminalSummary(terminalEvent) };
          break;
        }

        if (terminalEvent.type !== "DELEGATION_REQUESTED") {
          if (
            agent.roleId === "orchestrator" &&
            terminalEvent.type === "RESULT" &&
            input.completionContract
          ) {
            const gate = await this.#evaluateCompletion(
              input,
              state,
              null,
            );
            if (!gate.passed) {
              state.completionRejections += 1;
              if (!checkpoint) {
                messages.push({
                  role: "assistant",
                  content: JSON.stringify({
                    decision: "RETURN_RESULT",
                    reason: "汇总当前结果",
                    expectedProgress: "宣告完成",
                    payload: {
                      summary: terminalEvent.payload.summary,
                      evidence: terminalEvent.payload.evidence,
                      remainingRisks: terminalEvent.payload.remainingRisks,
                    },
                    fallback: "继续验证",
                  }),
                  toolCalls: [],
                });
              }
              messages.push(completionGateMessage(gate.criteria));
              if (state.completionRejections >= MAX_COMPLETION_REJECTIONS) {
                const finalEvent = stopped(
                  state.turns,
                  "completion contract rejected the result repeatedly",
                );
                await onEvent({ type: "AGENT_EVENT", agent, event: finalEvent });
                this.#finishInstance(agent, finalEvent, "BLOCKED");
                outcome = {
                  agent,
                  finalEvent,
                  summary: terminalSummary(finalEvent),
                  completion: gate,
                };
                break;
              }
              continue;
            }
            this.#finishInstance(agent, terminalEvent, "SUCCEEDED");
            outcome = {
              agent,
              finalEvent: terminalEvent,
              summary: terminalSummary(terminalEvent),
              completion: gate,
            };
            break;
          }

          const terminalStatus: AgentInstance["status"] =
            terminalEvent.type === "RESULT"
              ? "SUCCEEDED"
              : terminalEvent.type === "ASK_USER"
                ? "WAITING_USER"
                : terminalEvent.status === "FAILED"
                  ? "FAILED"
                  : "BLOCKED";
          this.#finishInstance(agent, terminalEvent, terminalStatus);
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
          this.dispatch.recordRejection({
            taskId: input.taskId,
            parentInstanceId: agent.instanceId,
            reason,
            objective: payload.objective,
          });
          if (!checkpoint) messages.push(delegationDecisionMessage(payload));
          messages.push(routingFailureMessage(payload, reason));
          rejectedDelegations += 1;
          if (agent.roleId === "orchestrator") {
            this.#trackProgress(state, lastChildSummary);
          }
          if (rejectedDelegations >= 2 && !state.recoveryMode) {
            const finalEvent = stopped(state.turns, "repeated delegation made no progress");
            await onEvent({ type: "AGENT_EVENT", agent, event: finalEvent });
            this.#finishInstance(agent, finalEvent, "BLOCKED");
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
          if (agent.roleId === "orchestrator") {
            this.#trackProgress(state, lastChildSummary);
          }
          if (rejectedDelegations >= 2 && !state.recoveryMode) {
            const finalEvent = stopped(state.turns, "delegation was rejected repeatedly");
            await onEvent({ type: "AGENT_EVENT", agent, event: finalEvent });
            this.#finishInstance(agent, finalEvent, "BLOCKED");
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
        const parentStatus = this.dispatch.getInstance(agent.instanceId);
        if (parentStatus?.status === "WAITING_CHILD") {
          this.dispatch.transition(agent.instanceId, "RUNNING");
        }
        lastChildSummary = childOutcome.summary;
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
            const verifierParentStatus = this.dispatch.getInstance(agent.instanceId);
            if (verifierParentStatus?.status === "WAITING_CHILD") {
              this.dispatch.transition(agent.instanceId, "RUNNING");
            }
            messages.push(childResultMessage(verificationOutcome));
            if (verificationOutcome.finalEvent.type === "ASK_USER") {
              outcome = {
                agent,
                finalEvent: verificationOutcome.finalEvent,
                summary: verificationOutcome.summary,
              };
              break;
            }
            if (input.completionContract) {
              const gate = await this.#evaluateCompletion(
                input,
                state,
                verificationOutcome,
              );
              if (!gate.passed) {
                messages.push(completionGateMessage(gate.criteria));
              }
            }
          }
        }

        if (agent.roleId === "orchestrator") {
          this.#trackProgress(state, lastChildSummary);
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

  #finishInstance(
    agent: AgentNode,
    finalEvent: TerminalAgentEvent,
    status: "SUCCEEDED" | "FAILED" | "BLOCKED" | "CANCELLED" | "WAITING_USER",
  ): void {
    const current = this.dispatch.getInstance(agent.instanceId);
    if (current && !["SUCCEEDED", "FAILED", "BLOCKED", "CANCELLED"].includes(current.status)) {
      if (status === "WAITING_USER") {
        this.dispatch.transition(agent.instanceId, "WAITING_USER");
        return;
      }
      this.dispatch.transition(agent.instanceId, status);
    }
    const result: AgentInstanceResult = {
      finalType: finalEvent.type,
      summary: terminalSummary(finalEvent),
      evidence: finalEvent.type === "RESULT" ? [...finalEvent.payload.evidence] : [],
      remainingRisks: finalEvent.type === "RESULT" ? [...finalEvent.payload.remainingRisks] : [],
      budgetUsed: { turns: 0, modelCalls: 0, wallMs: 0 },
    };
    if (status !== "WAITING_USER") {
      this.dispatch.settle(agent.instanceId, result);
    }
  }

  #trackProgress(state: RunState, lastChildSummary: string | null): void {
    const fingerprint = progressFingerprint(state, lastChildSummary);
    const previous = state.fingerprints.at(-1);
    state.fingerprints.push(fingerprint);
    if (fingerprint === previous) {
      state.stalledRounds += 1;
      if (state.recoveryMode && state.stalledRounds >= STALL_LIMIT + 1) {
        state.recoveryExhausted = true;
      }
    } else {
      state.stalledRounds = 0;
      if (state.recoveryMode && fingerprint !== previous) {
        state.recoveryMode = false;
        state.recoveryExhausted = false;
      }
    }
  }

  async #evaluateCompletion(
    input: MultiAgentRunInput,
    state: RunState,
    verifierOutcome: AgentOutcome | null,
  ): Promise<AgentCompletionState> {
    const contract = input.completionContract;
    if (!contract) {
      return { passed: true, criteria: [] };
    }
    const assessments: CriterionAssessment[] = [];

    let commandVerification: TaskVerificationResult | null = null;
    if (
      input.verifyCriteria &&
      contract.successCriteria.some((item) => item.verification.type === "command")
    ) {
      commandVerification = await input.verifyCriteria(contract);
    }

    for (const criterion of contract.successCriteria) {
      const required = criterion.required ?? true;
      if (criterion.verification.type === "command") {
        const found = commandVerification?.criteria.find(
          (item) => item.criterionId === criterion.id,
        );
        if (found) {
          assessments.push({
            criterionId: criterion.id,
            required,
            status: found.status,
            summary: found.summary,
            difference: found.difference,
            verifiedBy: "COMMAND_VERIFIER",
          });
          continue;
        }
        assessments.push({
          criterionId: criterion.id,
          required,
          status: "INCONCLUSIVE",
          summary: `${criterion.description}：缺少可用的确定性验证器`,
          difference: "命令验证器未执行",
          verifiedBy: "UNSUPPORTED",
        });
        continue;
      }
      if (criterion.verification.type === "agent_rubric") {
        if (verifierOutcome && verifierOutcome.finalEvent.type === "RESULT") {
          assessments.push({
            criterionId: criterion.id,
            required,
            status: "PASSED",
            summary: `${criterion.description}：独立 Verifier 通过`,
            difference: null,
            verifiedBy: "AGENT_VERIFIER",
          });
        } else if (verifierOutcome) {
          assessments.push({
            criterionId: criterion.id,
            required,
            status: "FAILED",
            summary: `${criterion.description}：独立 Verifier 未通过`,
            difference:
              verifierOutcome.finalEvent.type === "STOPPED"
                ? verifierOutcome.finalEvent.reason
                : verifierOutcome.summary,
            verifiedBy: "AGENT_VERIFIER",
          });
        } else {
          assessments.push({
            criterionId: criterion.id,
            required,
            status: "INCONCLUSIVE",
            summary: `${criterion.description}：尚未独立验证`,
            difference: "没有独立 Verifier 结论",
            verifiedBy: "UNSUPPORTED",
          });
        }
        continue;
      }
      assessments.push({
        criterionId: criterion.id,
        required,
        status: "INCONCLUSIVE",
        summary: `${criterion.description}：M3 尚不支持 ${criterion.verification.type} 自动验证`,
        difference: `没有可执行的 ${criterion.verification.type} verifier`,
        verifiedBy: "UNSUPPORTED",
      });
    }

    state.criteria = assessments;
    state.criteriaEvaluated = true;
    state.criteriaPassed = assessments.every(
      (item) => !item.required || item.status === "PASSED",
    );

    for (const assessment of assessments) {
      this.dispatch.addCriterionResult({
        taskId: input.taskId,
        criterionId: assessment.criterionId,
        status: assessment.status,
        summary: assessment.summary,
        difference: assessment.difference,
        evidenceIds: [],
        verifiedBy: assessment.verifiedBy,
        instanceId: verifierOutcome?.agent.instanceId ?? null,
      });
    }
    return { passed: state.criteriaPassed, criteria: assessments };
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
        this.dispatch.recordRejection({
          taskId: input.taskId,
          parentInstanceId: parent.instanceId,
          reason: "子任务需要写入，但本轮未获得写入授权",
          objective: payload.objective,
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
      this.dispatch.recordRejection({
        taskId: input.taskId,
        parentInstanceId: parent.instanceId,
        reason: `${route.action}: ${route.reason}`,
        objective: payload.objective,
      });
      return null;
    }
    const selection = route.selection;

    const parentCurrent = this.dispatch.getInstance(parent.instanceId);
    if (parentCurrent?.status === "RUNNING") {
      this.dispatch.transition(parent.instanceId, "WAITING_CHILD");
    }

    const childFingerprint = objectiveFingerprint(selection.objective);
    const budget = {
      turns: Math.max(1, selection.requestedBudget.maxTurns),
      modelCalls: Math.max(
        1,
        Math.min(input.maxModelCalls - state.modelCalls, selection.requestedBudget.maxTurns),
      ),
      wallMs: Math.max(1, Math.round(selection.requestedBudget.maxMinutes * 60_000)),
    };
    const childRiskLevels: ToolRiskLevel[] = state.writeAuthorized
      ? ["read", "write", "external"]
      : ["read", "external"];
    const childTools = selection.role.tools.filter((toolName) => {
      if (!input.allowedTools.includes(toolName)) return false;
      const tool = this.tools.get(toolName);
      return (
        tool.modelCallable !== false && childRiskLevels.includes(tool.riskLevel)
      );
    });

    try {
      const decision = this.dispatch.authorize({
        taskId: input.taskId,
        parentInstanceId: parent.instanceId,
        roleId: selection.roleId,
        objective: selection.objective,
      });
      const { instance } = this.dispatch.dispatch({
        taskId: input.taskId,
        routingDecisionId: decision.id,
        parentInstanceId: parent.instanceId,
        roleId: selection.roleId,
        roleVersion: selection.role.version,
        objective: selection.objective,
        objectiveFingerprint: childFingerprint,
        depth: parent.depth + 1,
        taskAllowedTools: input.allowedTools,
        parentGrantableTools: input.allowedTools,
        allowedTools: childTools,
        budget,
      });
      const child: AgentNode = {
        instanceId: instance.id,
        parentInstanceId: parent.instanceId,
        roleId: instance.roleId,
        depth: instance.depth,
        objective: instance.objective,
      };
      await onEvent({
        type: "ROLE_ROUTED",
        parent,
        child,
        reason: route.reason,
        source: route.source,
      });
      return { child, route };
    } catch (error) {
      const reason =
        error instanceof DispatchRejectedError
          ? `${error.rejection.code}: ${error.rejection.reason}`
          : error instanceof Error
            ? error.message
            : String(error);
      const current = this.dispatch.getInstance(parent.instanceId);
      if (current && current.status === "WAITING_CHILD") {
        this.dispatch.transition(parent.instanceId, "RUNNING");
      }
      await onEvent({
        type: "ROUTING_REJECTED",
        parent,
        objective: payload.objective,
        reason,
      });
      return null;
    }
  }
}
