import { FinishError } from "../../shared/errors.js";
import {
  INSTANCE_STATUSES,
  TERMINAL_INSTANCE_STATUSES,
  type InstanceStatus,
} from "./types.js";

const ALLOWED_TRANSITIONS: Readonly<Record<InstanceStatus, readonly InstanceStatus[]>> = {
  CREATED: ["RUNNING", "WAITING_USER", "CANCELLED"],
  RUNNING: [
    "WAITING_CHILD",
    "WAITING_USER",
    "SUCCEEDED",
    "FAILED",
    "BLOCKED",
    "CANCELLED",
  ],
  WAITING_CHILD: ["RUNNING", "WAITING_USER", "FAILED", "BLOCKED", "CANCELLED"],
  WAITING_USER: ["RUNNING", "FAILED", "BLOCKED", "CANCELLED"],
  SUCCEEDED: [],
  FAILED: [],
  BLOCKED: [],
  CANCELLED: [],
};

export class InvalidInstanceTransitionError extends FinishError {
  public constructor(from: InstanceStatus, to: InstanceStatus) {
    super(
      `Illegal agent instance transition: ${from} -> ${to}`,
      "INVALID_INSTANCE_TRANSITION",
    );
  }
}

export function isTerminalInstanceStatus(status: InstanceStatus): boolean {
  return TERMINAL_INSTANCE_STATUSES.includes(status);
}

export function canTransitionInstance(from: InstanceStatus, to: InstanceStatus): boolean {
  return ALLOWED_TRANSITIONS[from].includes(to);
}

export function assertInstanceTransition(from: InstanceStatus, to: InstanceStatus): void {
  if (!canTransitionInstance(from, to)) {
    throw new InvalidInstanceTransitionError(from, to);
  }
}

export function allowedInstanceTransitions(from: InstanceStatus): readonly InstanceStatus[] {
  return ALLOWED_TRANSITIONS[from];
}

export function assertInstanceStatus(value: string): InstanceStatus {
  const status = INSTANCE_STATUSES.find((item) => item === value);
  if (!status) {
    throw new FinishError(`Unknown agent instance status: ${value}`, "INVALID_INSTANCE_STATUS");
  }
  return status;
}
