import type { ConversationAttachment, RunAttachment } from "./run-client";

export const MAX_ATTACHMENTS_PER_MESSAGE = 4;
export const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;
export const MAX_IMAGE_DIMENSION = 8_192;
export const MAX_IMAGE_PIXELS = 16_777_216;

export interface AttachmentDraft {
  /** 本次提交的原样快照，`data` 是文件的标准 Base64。 */
  data: string;
  mediaType: string;
  name: string;
  width: number;
  height: number;
  /** 本机预览用的 object URL；移除、替换或卸载时释放。 */
  previewUrl: string;
}

export interface AttachmentFailure {
  name: string;
  reason: string;
}

export interface ReadAttachmentResult {
  attachments: AttachmentDraft[];
  failures: AttachmentFailure[];
}

/**
 * 读取并预览用户选择的本地图片。预览校验只覆盖格式、大小与尺寸；服务端仍会
 * 以原始字节做最终校验。返回对象不含 model 相关数据，保持在浏览器端轻量解析。
 */
export async function readAttachments(
  files: readonly File[],
): Promise<ReadAttachmentResult> {
  const attachments: AttachmentDraft[] = [];
  const failures: AttachmentFailure[] = [];
  for (const file of files) {
    try {
      if (!(file.type === "image/jpeg" || file.type === "image/png")) {
        failures.push({
          name: file.name,
          reason: "只支持 JPEG 和 PNG 图片。",
        });
        continue;
      }
      if (file.size > MAX_ATTACHMENT_BYTES) {
        failures.push({
          name: file.name,
          reason: "单张图片不能超过 5 MiB。",
        });
        continue;
      }
      const data = await fileToBase64(file);
      const { width, height } = await imageDimensions(data, file.type);
      if (
        width > MAX_IMAGE_DIMENSION ||
        height > MAX_IMAGE_DIMENSION ||
        width * height > MAX_IMAGE_PIXELS
      ) {
        failures.push({
          name: file.name,
          reason: "图片尺寸超过限制。",
        });
        continue;
      }
      if (attachments.length >= MAX_ATTACHMENTS_PER_MESSAGE) {
        failures.push({
          name: file.name,
          reason: `每条消息最多 ${MAX_ATTACHMENTS_PER_MESSAGE} 张图片。`,
        });
        continue;
      }
      attachments.push({
        data,
        mediaType: file.type,
        name: file.name,
        width,
        height,
        previewUrl: URL.createObjectURL(file),
      });
    } catch {
      failures.push({ name: file.name, reason: "图片无法读取或解码。" });
    }
  }
  return { attachments, failures };
}

export function toTurnAttachments(
  drafts: readonly AttachmentDraft[],
): ConversationAttachment[] {
  return drafts.map((draft, index) => ({
    id: `draft-${index}`,
    name: draft.name,
    mediaType: draft.mediaType,
    width: draft.width,
    height: draft.height,
    previewUrl: draft.previewUrl,
  }));
}

export function toRunAttachments(drafts: readonly AttachmentDraft[]): RunAttachment[] {
  return drafts.map(({ data, mediaType, name }) => ({ data, mediaType, name }));
}

export function sameAttachmentContent(
  left: readonly AttachmentDraft[],
  right: readonly AttachmentDraft[],
): boolean {
  return left.length === right.length && left.every(({ name, mediaType, data }, index) => {
    const attachment = right[index];
    return attachment !== undefined && name === attachment.name &&
      mediaType === attachment.mediaType && data === attachment.data;
  });
}

export function releaseAttachmentDraft(draft: AttachmentDraft): void {
  URL.revokeObjectURL(draft.previewUrl);
}

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error ?? new Error("读取文件失败。"));
    reader.onload = () => {
      const result = reader.result;
      if (typeof result !== "string") {
        reject(new Error("读取文件失败。"));
        return;
      }
      const comma = result.indexOf(",");
      resolve(comma === -1 ? result : result.slice(comma + 1));
    };
    reader.readAsDataURL(file);
  });
}

function imageDimensions(
  base64: string,
  mediaType: string,
): Promise<{ width: number; height: number }> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve({ width: image.naturalWidth, height: image.naturalHeight });
    image.onerror = () => reject(new Error("图片无法解码。"));
    image.src = `data:${mediaType};base64,${base64}`;
  });
}
