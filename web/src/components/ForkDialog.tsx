import type { ForkDialogState } from "../hooks/useConversationFork";
import { AttachmentThumbnails } from "./AttachmentThumbnails";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogFooter,
  DialogHeader,
} from "./ui/dialog";
import { primaryButtonClasses, secondaryButtonClasses } from "./view-styles";

/**
 * 分叉确认框：展示父会话标题、选中消息原文和包含范围。取消留在原页，确认后
 * 切到新子会话。提交中禁用两个按钮，失败就地提示并可重试。
 *
 * 运行中打开时预览的是本轮开场消息，包含范围按「本轮开场消息」标注，并展示该
 * 消息的图片附件；纯图片开场没有原文，用占位文案说明。
 */
export function ForkDialog({
  state,
  onCancel,
  onConfirm,
}: {
  state: ForkDialogState | null;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const submitting = state?.status === "submitting";
  const anchorText = state?.anchorText.trim() ?? "";
  return (
    <Dialog open={state !== null} onClose={onCancel} dismissible={!submitting}>
      {state !== null && (
        <DialogContent size="md" closeDisabled={submitting}>
          <DialogHeader
            eyebrow="FORK CONVERSATION"
            title="分叉子会话"
            description={`父会话 · ${state.parentTitle}`}
          />
          <DialogBody>
            <blockquote className="rounded-[10px] border border-[rgba(20,32,27,0.12)] bg-[#f4f3ed] px-3 py-2.5 text-sm break-words whitespace-pre-wrap">
              <span className="mb-1 block text-xs text-[#657068]">
                {state.source === "opening"
                  ? "本轮开场消息 · 包含本条"
                  : "分叉点 · 包含本条"}
              </span>
              {anchorText === "" ? (
                <span className="text-[#8a938d]">（本条消息只有图片）</span>
              ) : (
                anchorText
              )}
              {state.attachments.length > 0 && (
                <AttachmentThumbnails
                  attachments={state.attachments}
                  conversationId={state.conversationId}
                />
              )}
            </blockquote>
            <p className="mt-3 text-sm leading-6 text-[#657068]">
              子会话继承截至这条消息的历史。它会使用当前项目工作目录。
            </p>
            {state.status === "error" && state.error !== undefined && (
              <p className="mt-3 text-sm text-[#a33d35]" role="alert">
                {state.error}
              </p>
            )}
          </DialogBody>
          <DialogFooter>
            <button
              type="button"
              className={secondaryButtonClasses}
              disabled={submitting}
              onClick={onCancel}
            >
              取消
            </button>
            <button
              type="button"
              className={`min-w-[112px] ${primaryButtonClasses}`}
              disabled={submitting}
              onClick={onConfirm}
            >
              {submitting ? "正在创建…" : "创建子会话"}
            </button>
          </DialogFooter>
        </DialogContent>
      )}
    </Dialog>
  );
}
