import type { LlmProvider } from "../provider-protocol.js";

export const STREAM_IDLE_TIMEOUT_MS = 180_000;

export interface ProviderRequestOptions {
  readonly timeout: number;
  readonly maxRetries: number;
  readonly signal?: AbortSignal;
}

export function streamingRequestOptions(signal: AbortSignal): ProviderRequestOptions {
  return { timeout: 60_000, maxRetries: 0, signal };
}

export function validateTokenLimits(
  options: Pick<LlmProvider, "contextWindowTokens" | "maxOutputTokens">,
  providerName: string,
): void {
  validateOptionalPositiveInteger(options.contextWindowTokens, `${providerName} contextWindowTokens`);
  validateOptionalPositiveInteger(options.maxOutputTokens, `${providerName} maxOutputTokens`);
}

function validateOptionalPositiveInteger(value: number | undefined, name: string): void {
  if (value !== undefined && (!Number.isSafeInteger(value) || value <= 0)) {
    throw new Error(`${name} must be a positive integer.`);
  }
}
