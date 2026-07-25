import { z } from "zod";

export const FileEditActionSchema = z.object({
  path: z.string().min(1),
  content: z.string(),
});

export const FakePlannerStateSchema = z.object({
  phase: z.enum(["ACTION", "VERIFY", "COMPLETED"]),
  action: FileEditActionSchema.nullable(),
  verificationStatus: z.enum(["NOT_RUN", "PASSED", "FAILED", "INCONCLUSIVE"]),
  startedAt: z.iso.datetime(),
  lastDifference: z.string().nullable(),
});

export const FakePlannerDecisionSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("WRITE_FILE"),
    path: z.string().min(1),
    content: z.string(),
  }),
  z.object({ type: z.literal("VERIFY") }),
]);

export type FileEditAction = z.infer<typeof FileEditActionSchema>;
export type FakePlannerState = z.infer<typeof FakePlannerStateSchema>;
export type FakePlannerDecision = z.infer<typeof FakePlannerDecisionSchema>;

export class FakePlanner {
  public createState(action: FileEditAction | null, startedAt: string): FakePlannerState {
    return FakePlannerStateSchema.parse({
      phase: action ? "ACTION" : "VERIFY",
      action,
      verificationStatus: "NOT_RUN",
      startedAt,
      lastDifference: null,
    });
  }

  public next(state: FakePlannerState): FakePlannerDecision {
    const parsed = FakePlannerStateSchema.parse(state);
    if (parsed.phase === "ACTION" && parsed.action) {
      return {
        type: "WRITE_FILE",
        path: parsed.action.path,
        content: parsed.action.content,
      };
    }
    return { type: "VERIFY" };
  }

  public afterAction(state: FakePlannerState, succeeded: boolean): FakePlannerState {
    return FakePlannerStateSchema.parse({
      ...state,
      phase: succeeded ? "VERIFY" : "ACTION",
      verificationStatus: "NOT_RUN",
      lastDifference: succeeded ? null : "文件操作未成功",
    });
  }

  public afterVerification(
    state: FakePlannerState,
    status: "PASSED" | "FAILED" | "INCONCLUSIVE",
    difference: string | null,
  ): FakePlannerState {
    return FakePlannerStateSchema.parse({
      ...state,
      phase: status === "PASSED" ? "COMPLETED" : state.action ? "ACTION" : "VERIFY",
      verificationStatus: status,
      lastDifference: difference,
    });
  }
}
