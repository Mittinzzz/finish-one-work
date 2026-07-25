import { AnthropicProvider } from "./providers/anthropic-provider.js";
import { GeminiProvider } from "./providers/gemini-provider.js";
import { OpenAICompatibleProvider } from "./providers/openai-compatible-provider.js";
import { OpenAIProvider } from "./providers/openai-provider.js";
import { ModelProviderRegistry } from "./provider-registry.js";

export function createDefaultModelProviders(): ModelProviderRegistry {
  return new ModelProviderRegistry([
    new OpenAIProvider(),
    new AnthropicProvider(),
    new GeminiProvider(),
    new OpenAICompatibleProvider({
      baseURL:
        process.env.FINISH_OPENAI_COMPATIBLE_BASE_URL ?? "https://api.deepseek.com",
      apiKeyEnv: process.env.FINISH_OPENAI_COMPATIBLE_API_KEY_ENV ?? "DEEPSEEK_API_KEY",
      defaultModel: process.env.FINISH_OPENAI_COMPATIBLE_MODEL ?? "deepseek-chat",
    }),
  ]);
}
