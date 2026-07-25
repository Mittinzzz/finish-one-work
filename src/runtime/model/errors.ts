import { FinishError } from "../../shared/errors.js";
import type { InternalModelEvent, ModelProviderId } from "./types.js";

export type ModelErrorCode =
  | "AUTHENTICATION"
  | "RATE_LIMIT"
  | "TIMEOUT"
  | "CONTEXT_LENGTH"
  | "INVALID_REQUEST"
  | "UNSUPPORTED_CAPABILITY"
  | "PROVIDER_UNAVAILABLE"
  | "PROTOCOL_ERROR"
  | "UNKNOWN";

export class ModelProviderError extends FinishError {
  public constructor(
    public readonly providerId: ModelProviderId,
    public readonly modelCode: ModelErrorCode,
    message: string,
    public readonly retryable: boolean,
    public readonly status?: number,
    options?: ErrorOptions,
  ) {
    super(message, `MODEL_${modelCode}`, options);
  }

  public toEvent(): InternalModelEvent {
    return {
      type: "ERROR",
      code: this.modelCode,
      message: this.message,
      retryable: this.retryable,
      ...(this.status === undefined ? {} : { status: this.status }),
    };
  }
}

interface ErrorLike {
  status?: number;
  code?: string;
  name?: string;
  message?: string;
}

export function normalizeProviderError(
  providerId: ModelProviderId,
  error: unknown,
): ModelProviderError {
  if (error instanceof ModelProviderError) {
    return error;
  }
  const value = error as ErrorLike;
  const status = typeof value?.status === "number" ? value.status : undefined;
  const message = value?.message ?? String(error);
  const lower = `${value?.code ?? ""} ${value?.name ?? ""} ${message}`.toLowerCase();
  if (status === 401 || status === 403) {
    return new ModelProviderError(providerId, "AUTHENTICATION", message, false, status, {
      cause: error,
    });
  }
  if (status === 429 || lower.includes("rate limit") || lower.includes("resource_exhausted")) {
    return new ModelProviderError(providerId, "RATE_LIMIT", message, true, status, {
      cause: error,
    });
  }
  if (status === 408 || lower.includes("timeout") || lower.includes("aborted")) {
    return new ModelProviderError(providerId, "TIMEOUT", message, true, status, {
      cause: error,
    });
  }
  if (lower.includes("context") && (lower.includes("length") || lower.includes("token"))) {
    return new ModelProviderError(providerId, "CONTEXT_LENGTH", message, false, status, {
      cause: error,
    });
  }
  if (status !== undefined && status >= 500) {
    return new ModelProviderError(providerId, "PROVIDER_UNAVAILABLE", message, true, status, {
      cause: error,
    });
  }
  if (status !== undefined && status >= 400) {
    return new ModelProviderError(providerId, "INVALID_REQUEST", message, false, status, {
      cause: error,
    });
  }
  return new ModelProviderError(providerId, "UNKNOWN", message, false, status, {
    cause: error,
  });
}
