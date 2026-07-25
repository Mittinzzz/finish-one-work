import { FinishError } from "../../shared/errors.js";
import type { TaskStatus } from "./types.js";

const ALLOWED_TRANSITIONS: Readonly<Record<TaskStatus, readonly TaskStatus[]>> = {
  DRAFT: ["READY", "CANCELLED"],
  READY: ["RUNNING", "CANCELLED"],
  RUNNING: [
    "VERIFYING",
    "WAITING_USER",
    "PAUSED",
    "BLOCKED",
    "FAILED",
    "CANCELLED",
  ],
  VERIFYING: [
    "RUNNING",
    "WAITING_USER",
    "PAUSED",
    "BLOCKED",
    "COMPLETED",
    "FAILED",
    "CANCELLED",
  ],
  WAITING_USER: ["READY", "RUNNING", "PAUSED", "FAILED", "CANCELLED"],
  PAUSED: ["READY", "RUNNING", "CANCELLED"],
  BLOCKED: ["READY", "RUNNING", "FAILED", "CANCELLED"],
  COMPLETED: [],
  FAILED: [],
  CANCELLED: [],
};

export class InvalidTaskTransitionError extends FinishError {
  public constructor(from: TaskStatus, to: TaskStatus) {
    super(`Illegal task state transition: ${from} -> ${to}`, "INVALID_TASK_TRANSITION");
  }
}

export function canTransitionTask(from: TaskStatus, to: TaskStatus): boolean {
  return ALLOWED_TRANSITIONS[from].includes(to);
}

export function assertTaskTransition(from: TaskStatus, to: TaskStatus): void {
  if (!canTransitionTask(from, to)) {
    throw new InvalidTaskTransitionError(from, to);
  }
}

export function allowedTaskTransitions(from: TaskStatus): readonly TaskStatus[] {
  return ALLOWED_TRANSITIONS[from];
}
