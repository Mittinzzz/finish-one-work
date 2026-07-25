import { ConflictError, NotFoundError } from "../../shared/errors.js";
import type { ModelProvider, ModelProviderId } from "./types.js";

export class ModelProviderRegistry {
  readonly #providers = new Map<ModelProviderId, ModelProvider>();

  public constructor(providers: readonly ModelProvider[] = []) {
    for (const provider of providers) {
      this.register(provider);
    }
  }

  public register(provider: ModelProvider): ModelProvider {
    if (this.#providers.has(provider.id)) {
      throw new ConflictError(`Model provider already registered: ${provider.id}`);
    }
    this.#providers.set(provider.id, provider);
    return provider;
  }

  public get(id: ModelProviderId): ModelProvider {
    const provider = this.#providers.get(id);
    if (!provider) {
      throw new NotFoundError("ModelProvider", id);
    }
    return provider;
  }

  public list(): readonly ModelProvider[] {
    return [...this.#providers.values()].sort((left, right) => left.id.localeCompare(right.id));
  }
}
