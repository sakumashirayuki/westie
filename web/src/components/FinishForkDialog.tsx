import type { FinishForkDialogState } from "../hooks/useConversationFork";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogFooter,
  DialogHeader,
} from "./ui/dialog";
import {
  dangerButtonClasses,
  inputClasses,
  primaryButtonClasses,
  secondaryButtonClasses,
  smallButtonClasses,
} from "./view-styles";

/**
 * 结束子会话确认框：同屏展示回传对象、可编辑摘要与三个结果按钮。
 *
 * 生成摘要期间锁定编辑与回传，取消与丢弃仍可用；失败保留原稿并提示。摘要
 * 去首尾空白后为空时禁用「回传并结束」；提交中禁用全部动作防连点。
 */
export function FinishForkDialog({
  state,
  running,
  onCancel,
  onChangeSummary,
  onGenerate,
  onCancelGenerate,
  onSubmit,
}: {
  state: FinishForkDialogState | null;
  /** 子会话是否仍在运行；运行中不能结束。 */
  running: boolean;
  onCancel: () => void;
  onChangeSummary: (summary: string) => void;
  onGenerate: () => void;
  onCancelGenerate: () => void;
  onSubmit: (action: "return" | "discard" | "check") => void;
}) {
  const submitting = state?.status === "submitting";
  const generating = state?.generating === true;
  const unconfirmed = state?.status === "unconfirmed";
  const locked = submitting || generating || unconfirmed;
  const summaryEmpty = (state?.summary ?? "").trim() === "";

  return (
    <Dialog open={state !== null} onClose={onCancel} dismissible={!submitting}>
      {state !== null && (
        <DialogContent size="md" closeDisabled={submitting}>
          <DialogHeader
            eyebrow="FINISH CHILD CONVERSATION"
            title="结束子会话"
            description={`回传到 · ${state.parentTitle}`}
          />
          <DialogBody>
            <p className="text-sm leading-6 text-[#657068]">
              两种操作都会从会话树移除该子会话。回传时，父会话会保留你确认的摘要。
            </p>

            <div className="mt-4 flex items-center justify-between gap-2">
              <label
                className="text-sm font-bold"
                htmlFor="fork-return-summary"
              >
                回传摘要
              </label>
              {generating ? (
                <button
                  type="button"
                  className={smallButtonClasses}
                  onClick={onCancelGenerate}
                >
                  取消生成
                </button>
              ) : (
                <button
                  type="button"
                  className={smallButtonClasses}
                  disabled={
                    locked || !state.canGenerate || running
                  }
                  title={
                    state.canGenerate
                      ? undefined
                      : "子会话产生消息后可生成摘要。"
                  }
                  onClick={onGenerate}
                >
                  生成摘要
                </button>
              )}
            </div>

            <textarea
              id="fork-return-summary"
              className={`${inputClasses} mt-1.5 min-h-[105px] resize-y`}
              rows={4}
              value={state.summary}
              readOnly={locked}
              disabled={submitting}
              aria-describedby="fork-return-summary-status"
              onChange={(event) => onChangeSummary(event.target.value)}
            />

            <p
              id="fork-return-summary-status"
              className="mt-1.5 text-xs text-[#657068]"
              role="status"
            >
              {statusText(state, running)}
            </p>

            {(state.status === "error" || unconfirmed) && state.error !== undefined && (
              <p className="mt-2 text-sm text-[#a33d35]" role="alert">
                {state.error}
              </p>
            )}
          </DialogBody>
          <DialogFooter
            note={
              running
                ? "子会话正在运行，停止或等待运行结束后再结束。"
                : undefined
            }
          >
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
              className={dangerButtonClasses}
              disabled={submitting || unconfirmed || running}
              onClick={() => onSubmit("discard")}
            >
              {submitting ? "正在提交…" : "丢弃子会话"}
            </button>
            <button
              type="button"
              className={`min-w-[112px] ${primaryButtonClasses}`}
              disabled={!unconfirmed && (locked || running || summaryEmpty)}
              onClick={() => onSubmit(unconfirmed ? "check" : "return")}
            >
              {submitting && "正在提交…"}
              {unconfirmed && "重新检查"}
              {!submitting && !unconfirmed && "回传并结束"}
            </button>
          </DialogFooter>
        </DialogContent>
      )}
    </Dialog>
  );
}

function statusText(
  state: FinishForkDialogState,
  running: boolean,
): string {
  if (state.generating) return "正在生成摘要…可直接丢弃子会话。";
  if (state.status === "unconfirmed") return "摘要草稿已保留。";
  if (state.partial) return "部分历史消息未纳入摘要，请核对后再回传。";
  if (running) return "子会话正在运行，结束前请先停止或等待。";
  if (!state.canGenerate) return "子会话产生消息后可生成摘要。";
  if (state.summary.trim() === "") return "填写摘要后可回传，也可以直接丢弃。";
  return "摘要已就绪，可编辑后回传。";
}
