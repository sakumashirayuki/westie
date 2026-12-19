import type { ConversationSummary } from "../run-client";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
} from "./ui/dialog";
import { dangerButtonClasses, secondaryButtonClasses } from "./view-styles";

export interface DeleteConversationDialogState {
  conversation: ConversationSummary;
  status: "confirming" | "submitting" | "error";
  error?: string;
}

export function DeleteConversationDialog({
  state,
  onCancel,
  onSubmit,
}: {
  state: DeleteConversationDialogState | null;
  onCancel: () => void;
  onSubmit: () => void;
}) {
  const submitting = state?.status === "submitting";
  return (
    <Dialog open={state !== null} onClose={onCancel} dismissible={!submitting}>
      {state !== null && (
        <DialogContent size="sm" closeDisabled={submitting}>
          <DialogHeader
            eyebrow="DELETE CONVERSATION"
            eyebrowClassName="text-[#9a4c44]"
            title="删除会话？"
            description={
              <>
                将永久删除项目 <strong>{state.conversation.workspace.name}</strong> 的根会话
                <span className="ml-1 font-mono">
                  {state.conversation.id.slice(0, 8)}
                </span>
                ，删除范围包括：
              </>
            }
          />
          {/* 删除以根会话为单位：范围逐项列出，避免用户以为只删当前这一层。 */}
          <ul className="list-disc space-y-1 px-6 pt-3 text-sm text-[#3c4741] max-[600px]:px-[18px]">
            <li>该根会话及其全部消息、插话与 Run 记录。</li>
            <li>这些轮次里的图片附件。</li>
            <li>该根会话收到的子会话回传摘要。</li>
            <li>它下面已结束的子会话记录（子会话本身没有独立入口）。</li>
          </ul>
          <p className="px-6 pt-2 text-sm text-[#a33d35] max-[600px]:px-[18px]">
            删除后无法恢复。
          </p>
          {state.status === "error" && (
            <p className="px-6 pt-3 text-sm text-[#a33d35] max-[600px]:px-[18px]" role="alert">
              {state.error}
            </p>
          )}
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
              className={`min-w-[104px] ${dangerButtonClasses}`}
              disabled={submitting}
              onClick={onSubmit}
            >
              {submitting ? "正在删除…" : "确认删除"}
            </button>
          </DialogFooter>
        </DialogContent>
      )}
    </Dialog>
  );
}
