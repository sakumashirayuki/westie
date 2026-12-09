import type { TranscriptMessage } from "../transcript.js";
import type { ProviderAttachment } from "../provider-protocol.js";

/** 模型请求引用的图片找不到时抛出的内部错误。 */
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
    if (message.role !== "user" || !("attachmentIds" in message)) continue;
    for (const id of message.attachmentIds) {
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

const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

export function projectImageContext(
  transcript: readonly TranscriptMessage[],
  loadSize: (id: string) => number | undefined,
  policy: { readonly tokensPerImage: number; readonly maxImages?: number } | undefined,
): { readonly transcript: readonly TranscriptMessage[]; readonly imageTokens: number } {
  const retained = new Set<TranscriptMessage>();
  let bytes = 0;
  let count = 0;
  if (policy !== undefined) {
    for (let index = transcript.length - 1; index >= 0; index -= 1) {
      const message = transcript[index];
      if (message?.role !== "user" || !("attachmentIds" in message)) continue;
      const ids = message.attachmentIds;
      if (policy.maxImages !== undefined && count + ids.length > policy.maxImages) break;
      let groupBytes = 0;
      for (const id of ids) {
        const size = loadSize(id);
        if (size === undefined) {
          throw new AttachmentImageUnavailableError(`Attachment ${id} is unavailable.`);
        }
        groupBytes += size;
      }
      if (bytes + groupBytes > MAX_IMAGE_BYTES) break;
      retained.add(message);
      bytes += groupBytes;
      count += ids.length;
    }
  }
  return {
    transcript: transcript.map((message) =>
      retained.has(message) ? message : omitAttachmentImages(message)),
    imageTokens: count * (policy?.tokensPerImage ?? 0),
  };
}

export function omitAttachmentImages(message: TranscriptMessage): TranscriptMessage {
  if (message.role !== "user" || !("attachmentIds" in message)) return message;
  const { attachmentIds, ...textMessage } = message;
  const placeholder = `[图片附件已省略：${attachmentIds.length} 张]`;
  return {
    ...textMessage,
    content: message.content === "" ? placeholder : `${message.content}\n${placeholder}`,
  };
}
