import { Maximize2 } from "lucide-react";

import type { ConversationAttachment } from "../run-client";
import { ImagePreview } from "./ImagePreview";

/** 缩略图的最大宽高，单位是 CSS 像素。 */
export const THUMBNAIL_MAX_WIDTH = 280;
export const THUMBNAIL_MAX_HEIGHT = 216;

export function AttachmentThumbnails({
  attachments,
  conversationId,
}: {
  attachments: readonly ConversationAttachment[];
  conversationId: string;
}) {
  return (
    <div className="mt-3 flex flex-wrap items-start gap-2.5">
      {attachments.map((attachment) => {
        const src = attachment.previewUrl ?? attachmentUrl(conversationId, attachment.id);
        const { width, height } = thumbnailSize(attachment);
        return (
          <ImagePreview
            key={attachment.id}
            src={src}
            name={attachment.name}
            className="group relative block max-w-full overflow-hidden rounded-xl border border-[#d9dbd3] bg-[#eeefe9] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#176b4d]"
          >
            <img
              src={src}
              alt={attachment.name}
              width={width}
              height={height}
              loading="lazy"
              className="block h-auto max-w-full"
            />
            <span className="pointer-events-none absolute right-2 top-2 grid size-7 place-items-center rounded-md bg-[#14201b]/70 text-white opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100">
              <Maximize2 className="size-3.5" aria-hidden="true" />
            </span>
          </ImagePreview>
        );
      })}
    </div>
  );
}

/** 附件原始字节由同源 GET 提供；开发代理沿用现有 `/v1` 转发。 */
export function attachmentUrl(conversationId: string, attachmentId: string): string {
  return `/v1/agent/conversations/${encodeURIComponent(conversationId)}/attachments/${encodeURIComponent(attachmentId)}`;
}

/**
 * 按图片比例计算缩略图尺寸，供浏览器在加载前预留空间。
 */
function thumbnailSize(attachment: ConversationAttachment): { width: number; height: number } {
  if (attachment.width <= 0 || attachment.height <= 0) {
    return { width: 120, height: 120 };
  }
  const scale = Math.min(
    THUMBNAIL_MAX_WIDTH / attachment.width,
    THUMBNAIL_MAX_HEIGHT / attachment.height,
  );
  return {
    width: Math.max(1, Math.round(attachment.width * scale)),
    height: Math.max(1, Math.round(attachment.height * scale)),
  };
}
