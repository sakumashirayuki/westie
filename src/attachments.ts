import { randomUUID } from "node:crypto";

import sharp from "sharp";

export const MAX_ATTACHMENTS_PER_MESSAGE = 4;
export const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;
export const MAX_ATTACHMENT_FILENAME_CHARS = 255;
export const MAX_IMAGE_DIMENSION = 8_192;
export const MAX_IMAGE_PIXELS = 16_777_216;

export type AttachmentMediaType = "image/jpeg" | "image/png";

export interface AttachmentRequest {
  readonly name: string;
  readonly mediaType: string;
  /** 原始文件的标准 Base64 字符串。 */
  readonly data: string;
}

export interface ValidatedAttachment {
  readonly id: string;
  readonly name: string;
  readonly mediaType: AttachmentMediaType;
  readonly width: number;
  readonly height: number;
  /** 完整原始字节。 */
  readonly data: Buffer;
}

export interface AttachmentValidationIssue {
  readonly index: number;
  readonly reason: string;
}

/** 附件校验失败：整条消息被拒绝，`issues` 给出失败附件的下标与原因。 */
export class AttachmentValidationError extends Error {
  readonly issues: readonly AttachmentValidationIssue[];

  constructor(issues: readonly AttachmentValidationIssue[]) {
    super("One or more attachments are invalid.");
    this.name = "AttachmentValidationError";
    this.issues = issues;
  }
}

export interface ValidateAttachmentsOptions {
  readonly now?: () => string;
}

/**
 * 校验一条消息的全部附件。任一项失败都拒绝整条消息；成功项会生成服务端 UUID
 * 并保留原始字节。调用方在解码后把这些结果与用户消息、Run 一起写入同一事务。
 */
export async function validateAttachments(
  requests: readonly AttachmentRequest[],
  options: ValidateAttachmentsOptions = {},
): Promise<readonly ValidatedAttachment[]> {
  const issues: AttachmentValidationIssue[] = [];
  const validated: ValidatedAttachment[] = [];

  for (const [index, request] of requests.entries()) {
    try {
      validated.push(await validateOneAttachment(request));
    } catch (error) {
      issues.push({
        index,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }

  if (issues.length > 0) throw new AttachmentValidationError(issues);
  return validated;
}

async function validateOneAttachment(
  request: AttachmentRequest,
): Promise<ValidatedAttachment> {
  const filename = request.name.trim();
  if ([...filename].length === 0 || [...filename].length > MAX_ATTACHMENT_FILENAME_CHARS) {
    throw new Error(
      `File name must be between 1 and ${MAX_ATTACHMENT_FILENAME_CHARS} characters.`,
    );
  }
  if (
    request.mediaType !== "image/jpeg" &&
    request.mediaType !== "image/png"
  ) {
    throw new Error(
      `Unsupported media type ${JSON.stringify(request.mediaType)}.`,
    );
  }

  const bytes = decodeAttachmentBase64(request.data);
  if (bytes.byteLength > MAX_ATTACHMENT_BYTES) {
    throw new Error(`Image exceeds the ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MiB limit.`);
  }

  const sniffed = sniffImageMediaType(bytes);
  if (sniffed === undefined) {
    throw new Error("File content is not a JPEG or PNG image.");
  }
  if (sniffed !== request.mediaType) {
    throw new Error(
      `Declared ${request.mediaType} does not match the file content (${sniffed}).`,
    );
  }

  let metadata;
  try {
    metadata = await sharp(bytes).metadata();
  } catch (error) {
    throw new Error("Image could not be decoded.", { cause: error });
  }
  const orientation = metadata.orientation ?? 1;
  const swapsDimensions = orientation >= 5 && orientation <= 8;
  const width = swapsDimensions ? metadata.height : metadata.width;
  const height = swapsDimensions ? metadata.width : metadata.height;
  if (
    width === undefined ||
    height === undefined ||
    !Number.isSafeInteger(width) ||
    !Number.isSafeInteger(height) ||
    width < 1 ||
    height < 1 ||
    width > MAX_IMAGE_DIMENSION ||
    height > MAX_IMAGE_DIMENSION ||
    width * height > MAX_IMAGE_PIXELS
  ) {
    throw new Error(
      `Image dimensions exceed the ${MAX_IMAGE_DIMENSION}px edge or ` +
        `${MAX_IMAGE_PIXELS} total pixel limit.`,
    );
  }

  // 实际解码：metadata 不保证像素数据可完整读出，这里强制解出原始像素。
  try {
    await sharp(bytes).raw().toBuffer();
  } catch (error) {
    throw new Error("Image could not be fully decoded.", { cause: error });
  }

  return {
    id: randomUUID(),
    name: filename,
    mediaType: request.mediaType,
    width,
    height,
    data: bytes,
  };
}

export function decodeAttachmentBase64(data: string): Buffer {
  if (
    data.length === 0 ||
    data.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]*={0,2}$/.test(data)
  ) {
    throw new Error("Attachment data is not a valid Base64 string.");
  }
  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  const estimated = (data.length / 4) * 3 - padding;
  const bytes = Buffer.from(data, "base64");
  if (bytes.byteLength !== estimated) {
    throw new Error("Attachment data is not a valid Base64 string.");
  }
  return bytes;
}

export function sniffImageMediaType(bytes: Buffer): AttachmentMediaType | undefined {
  if (bytes.length < 8) return undefined;
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  return undefined;
}
