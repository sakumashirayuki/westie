import { supportsImageInput } from "../providers/image-input.js";
import type { LlmProvider } from "../provider-protocol.js";

/**
 * 按运行时的 Provider 与模型组合给出图片输入能力。该能力被会话详情和启动路由
 * 共同读取，避免两处各自实现一套模型判定。
 */
export function resolveSupportsImageInput(provider: LlmProvider): boolean {
  return supportsImageInput(provider);
}
