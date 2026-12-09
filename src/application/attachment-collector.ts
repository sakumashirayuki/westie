import type { TranscriptMessage } from "../transcript.js";
import type { ProviderAttachment } from "../provider-protocol.js";

/** 图片找不到或媒体类型不被支持时显式抛出的内部错误。 */
export class AttachmentImageUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AttachmentImageUnavailableError";
  }
}

/**
 * 从上下文投影中挑出仍保留的图片引用，并按引用顺序收集字节。上下文构建器在
 * 最终投影确定后调用；被压缩或裁剪的图片引用不会进入模型请求。
 */
export function collectProviderAttachments(
  transcript: readonly TranscriptMessage[],
  load: (id: string) => { readonly mediaType: string; readonly data: Buffer } | undefined,
): Map<string, ProviderAttachment> {
  const collected = new Map<string, ProviderAttachment>();
  for (const message of transcript) {
    if (message.role !== "user") continue;
    const ids = "attachmentIds" in message ? message.attachmentIds : [];
    for (const id of ids) {
      if (collected.has(id)) continue;
      const attachment = load(id);
      if (attachment === undefined) {
        throw new AttachmentImageUnavailableError(
          `Attachment ${id} is not available for the model request.`,
        );
      }
      collected.set(id, attachment);
    }
  }
  return collected;
}
