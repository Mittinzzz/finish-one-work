import { describe, expect, it } from "vitest";
import {
  InvalidTaskTransitionError,
  allowedTaskTransitions,
  assertTaskTransition,
  canTransitionTask,
} from "../src/core/task/state-machine.js";


describe("Task state machine", () => {
  it("accepts documented lifecycle transitions", () => {
    expect(canTransitionTask("DRAFT", "READY")).toBe(true);
    expect(canTransitionTask("READY", "RUNNING")).toBe(true);
    expect(canTransitionTask("RUNNING", "VERIFYING")).toBe(true);
    expect(canTransitionTask("VERIFYING", "COMPLETED")).toBe(true);
  });

  it("rejects illegal transitions", () => {
    expect(() => assertTaskTransition("DRAFT", "COMPLETED")).toThrow(
      InvalidTaskTransitionError,
    );
    expect(() => assertTaskTransition("RUNNING", "COMPLETED")).toThrow(
      "Illegal task state transition: RUNNING -> COMPLETED",
    );
    expect(() => assertTaskTransition("COMPLETED", "RUNNING")).toThrow(
      "Illegal task state transition: COMPLETED -> RUNNING",
    );
  });

  it("keeps terminal states terminal", () => {
    expect(allowedTaskTransitions("COMPLETED")).toEqual([]);
    expect(allowedTaskTransitions("FAILED")).toEqual([]);
    expect(allowedTaskTransitions("CANCELLED")).toEqual([]);
  });
});
