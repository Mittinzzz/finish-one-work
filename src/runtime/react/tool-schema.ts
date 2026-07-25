import { z } from "zod";
import type { ToolRegistry } from "../../tools/registry/tool-registry.js";
import type { InternalToolDefinition } from "../model/types.js";

export function modelTools(
  registry: ToolRegistry,
  allowedTools: readonly string[],
): InternalToolDefinition[] {
  return allowedTools.map((name) => {
    const tool = registry.get(name);
    if (tool.modelCallable === false) {
      throw new Error(`Tool is not model-callable: ${name}`);
    }
    return {
      name: tool.name,
      description: tool.description,
      inputSchema: z.toJSONSchema(tool.inputSchema, {
        target: "draft-7",
        unrepresentable: "any",
      }),
    };
  });
}
