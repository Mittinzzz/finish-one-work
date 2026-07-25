import { ModelProviderError } from "./errors.js";
import type { InternalToolDefinition, ModelProviderId } from "./types.js";

export interface ProviderToolNames {
  toProvider(internalName: string): string;
  toInternal(providerName: string): string;
}

export function createProviderToolNames(
  providerId: ModelProviderId,
  tools: readonly InternalToolDefinition[],
): ProviderToolNames {
  const forward = new Map<string, string>();
  const reverse = new Map<string, string>();
  for (const tool of tools) {
    const providerName = tool.name.replace(/[^a-zA-Z0-9_-]/g, "__");
    const existing = reverse.get(providerName);
    if (existing && existing !== tool.name) {
      throw new ModelProviderError(
        providerId,
        "INVALID_REQUEST",
        `tool names collide after provider encoding: ${existing}, ${tool.name}`,
        false,
      );
    }
    forward.set(tool.name, providerName);
    reverse.set(providerName, tool.name);
  }
  return {
    toProvider(internalName) {
      return forward.get(internalName) ?? internalName.replace(/[^a-zA-Z0-9_-]/g, "__");
    },
    toInternal(providerName) {
      return reverse.get(providerName) ?? providerName;
    },
  };
}
