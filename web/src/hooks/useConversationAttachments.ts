import { useCallback, useEffect, useRef, useState } from "react";

import {
  MAX_ATTACHMENTS_PER_MESSAGE,
  readAttachments,
  releaseAttachmentDraft,
  type AttachmentDraft,
} from "../attachments";

export function useConversationAttachments() {
  const [attachments, setAttachments] = useState<AttachmentDraft[]>([]);
  const attachmentsRef = useRef<AttachmentDraft[]>([]);
  const [attachmentFailures, setAttachmentFailures] = useState<string[]>([]);
  const [readingAttachments, setReadingAttachments] = useState(false);
  const pendingAttachmentReads = useRef(0);
  // 消息流继续使用已提交的预览地址，直到切换会话或离开页面。
  const submittedAttachmentPreviews = useRef(new Set<string>());
  const attachmentReadEpoch = useRef(0);

  const cleanup = useCallback(() => {
    attachmentReadEpoch.current += 1;
    pendingAttachmentReads.current = 0;
    for (const attachment of attachmentsRef.current) {
      if (!submittedAttachmentPreviews.current.has(attachment.previewUrl)) {
        releaseAttachmentDraft(attachment);
      }
    }
    submittedAttachmentPreviews.current.forEach((url) => URL.revokeObjectURL(url));
    submittedAttachmentPreviews.current.clear();
  }, []);
  useEffect(() => cleanup, [cleanup]);

  function replaceAttachments(next: AttachmentDraft[]): void {
    attachmentsRef.current = next;
    setAttachments(next);
  }

  function selectImages(files: readonly File[]): void {
    const epoch = attachmentReadEpoch.current;
    pendingAttachmentReads.current += 1;
    setReadingAttachments(true);

    void readAttachments(files).then(({ attachments: added, failures }) => {
      if (epoch !== attachmentReadEpoch.current) {
        for (const item of added) releaseAttachmentDraft(item);
        return;
      }

      const current = attachmentsRef.current;
      const available = Math.max(0, MAX_ATTACHMENTS_PER_MESSAGE - current.length);
      for (const item of added.slice(available)) {
        releaseAttachmentDraft(item);
        failures.push({
          name: item.name,
          reason: `每条消息最多 ${MAX_ATTACHMENTS_PER_MESSAGE} 张图片。`,
        });
      }
      replaceAttachments([...current, ...added.slice(0, available)]);
      setAttachmentFailures(failures.map((failure) => `${failure.name}：${failure.reason}`));
    }).finally(() => {
      if (epoch !== attachmentReadEpoch.current) return;
      pendingAttachmentReads.current -= 1;
      setReadingAttachments(pendingAttachmentReads.current > 0);
    });
  }

  function removeAttachment(index: number): void {
    const current = attachmentsRef.current;
    const target = current[index];
    if (target !== undefined && !submittedAttachmentPreviews.current.has(target.previewUrl)) {
      releaseAttachmentDraft(target);
    }
    replaceAttachments(current.filter((_, currentIndex) => currentIndex !== index));
  }

  function getReadyDraft(): readonly AttachmentDraft[] | undefined {
    return pendingAttachmentReads.current > 0 ? undefined : attachmentsRef.current;
  }

  function submitDraft(): void {
    for (const attachment of attachmentsRef.current) {
      submittedAttachmentPreviews.current.add(attachment.previewUrl);
    }
    replaceAttachments([]);
  }

  function restoreDraft(drafts: readonly AttachmentDraft[]): void {
    replaceAttachments([...drafts, ...attachmentsRef.current]);
  }

  function reset(): void {
    cleanup();
    setReadingAttachments(false);
    replaceAttachments([]);
    setAttachmentFailures([]);
  }

  return {
    attachments,
    attachmentFailures,
    readingAttachments,
    selectImages,
    removeAttachment,
    getReadyDraft,
    submitDraft,
    restoreDraft,
    reset,
  };
}
