import { describe, expect, it } from "vitest";
import { ModelCapabilityPolicy } from "../src/runtime/model/capability-policy.js";
import type { InternalModelRequest, ModelCapabilities } from "../src/runtime/model/types.js";

function request(): InternalModelRequest {
  return {
    model: "test-model",
    messages: [{ role: "user", content: "test", toolCalls: [] }],
    tools: [{ name: "fs.read", description: "read", inputSchema: { type: "object" } }],
    responseSchema: { type: "object" },
    maxOutputTokens: 100,
    timeoutMs: 1_000,
    allowParallelToolCalls: true,
    metadata: {},
  };
}

function capabilities(overrides: Partial<ModelCapabilities> = {}): ModelCapabilities {
  return {
    toolCalling: true,
    parallelToolCalling: true,
    structuredOutput: true,
    reasoning: false,
    imageInput: false,
    resumableResponse: false,
    ...overrides,
  };
}

describe("ModelCapabilityPolicy", () => {
  it("rejects tools when the selected model cannot call tools", () => {
    expect(() =>
      new ModelCapabilityPolicy().apply(
        "openai-compatible",
        capabilities({ toolCalling: false }),
        request(),
      ),
    ).toThrow("does not support tool calling");
  });

  it("safely disables parallel tools and downgrades structured output", () => {
    const result = new ModelCapabilityPolicy().apply(
      "openai-compatible",
      capabilities({ parallelToolCalling: false, structuredOutput: false }),
      request(),
    );
    expect(result.request.allowParallelToolCalls).toBe(false);
    expect(result.request.responseSchema).toBeUndefined();
    expect(result.request.messages).toHaveLength(2);
    expect(result.request.messages[0]?.role).toBe("system");
    expect(result.request.messages[0]?.content).toContain("STRUCTURED_OUTPUT_FALLBACK");
    expect(result.request.messages[0]?.content).toContain('"type":"object"');
    expect(result.request.messages[1]).toMatchObject({ role: "user", content: "test" });
    expect(result.degradations).toEqual([
      "parallel tool calls disabled",
      "structured output downgraded to validated text JSON",
    ]);
  });
});
