import type { LlmProvider } from "../provider-protocol.js";

const OPENAI_IMAGE_MODELS = new Set([
  "gpt-5.2",
  "gpt-5.2-2025-12-11",
]);

const DEEPSEEK_IMAGE_MODELS = new Set([
  "deepseek-flash",
  "deepseek-v4.1-flash",
]);

/**
 * 首版按 Provider 与模型的组合启用图片输入：OpenAI GPT-5.2 使用 Responses
 * `input_image`，DeepSeek Flash 使用 Chat Completions `image_url`。其余组合
 * 关闭图片入口。
 */
export function supportsImageInput(provider: LlmProvider): boolean {
  return resolveImageInputPolicy(provider) !== undefined;
}

interface ImageInputPolicy {
  readonly tokensPerImage: number;
  readonly maxImages?: number;
  readonly maxRequestBytes?: number;
}

export function resolveImageInputPolicy(provider: LlmProvider): ImageInputPolicy | undefined {
  const model = provider.model.trim().toLowerCase();
  if (isOpenAIProvider(provider) && OPENAI_IMAGE_MODELS.has(model)) {
    return { tokensPerImage: 7_373 };
  }
  if (isDeepSeekProvider(provider) && DEEPSEEK_IMAGE_MODELS.has(model)) {
    return { tokensPerImage: 1_024, maxImages: 14, maxRequestBytes: 48 * 1024 * 1024 };
  }
  return undefined;
}

/** Provider 类型来自运行时装配；通过 `model` 前缀无法区分时退回构造标记。 */
function isOpenAIProvider(provider: LlmProvider): boolean {
  return typeof (provider as { readonly imageInputKind?: unknown }).imageInputKind ===
      "string" &&
    (provider as { readonly imageInputKind?: unknown }).imageInputKind ===
      "responses";
}

function isDeepSeekProvider(provider: LlmProvider): boolean {
  return (provider as { readonly imageInputKind?: unknown }).imageInputKind ===
    "chat_completions";
}
