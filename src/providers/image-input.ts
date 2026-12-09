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
  const model = provider.model.trim().toLowerCase();
  if (isOpenAIProvider(provider)) {
    return OPENAI_IMAGE_MODELS.has(model);
  }
  if (isDeepSeekProvider(provider)) {
    return DEEPSEEK_IMAGE_MODELS.has(model);
  }
  return false;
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
