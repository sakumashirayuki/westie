import { ImagePlus, Maximize2, Minimize2, X } from "lucide-react";
import { useState } from "react";

import type { RunStatus } from "../run-state";
import type { AttachmentDraft } from "../attachments";
import { statusLabels, surfaceClasses } from "./view-styles";
import { ImagePreview } from "./ImagePreview";

const statusDotClasses: Record<RunStatus, string> = {
  idle: "bg-[#a4aaa6]",
  running:
    "animate-pulse bg-[#d88e25] shadow-[0_0_0_5px_rgba(216,142,37,0.12)] motion-reduce:animate-none",
  stopping: "animate-pulse bg-[#d88e25] motion-reduce:animate-none",
  completed: "bg-[#27835f]",
  error: "bg-[#b7473d]",
  cancelled: "bg-[#a4aaa6]",
};

export function ConversationComposer({
  input,
  status,
  hasConversation,
  hasTurns,
  projectSelecting,
  canControlRun,
  hasPendingInteraction,
  supportsImageInput,
  attachments,
  onInputChange,
  onSubmit,
  onSteer,
  onStop,
  onSelectImages,
  onRemoveAttachment,
  isStopping,
  readingAttachments = false,
}: {
  input: string;
  status: RunStatus;
  hasConversation: boolean;
  hasTurns: boolean;
  projectSelecting: boolean;
  canControlRun: boolean;
  hasPendingInteraction: boolean;
  supportsImageInput?: boolean;
  readingAttachments?: boolean;
  attachments: readonly AttachmentDraft[];
  onInputChange: (value: string) => void;
  onSubmit: () => void;
  onSteer: () => void;
  onStop: () => void;
  onSelectImages: (files: readonly File[]) => void;
  onRemoveAttachment: (index: number) => void;
  isStopping?: boolean;
}) {
  const running = status === "running" && isStopping !== true;
  const stopping = isStopping === true;
  const [expanded, setExpanded] = useState(false);
  const imageEntryDisabled =
    !hasConversation ||
    projectSelecting ||
    running ||
    stopping ||
    supportsImageInput !== true;
  const canSubmit =
    hasConversation &&
    !projectSelecting &&
    !readingAttachments &&
    (input.trim().length > 0 || attachments.length > 0);
  const canSteer = running && canControlRun && !!input.trim() && !projectSelecting;

  return (
    <form
      className={`${surfaceClasses} rounded-[18px] p-2.5 max-[600px]:rounded-[14px]`}
      onSubmit={(event) => {
        event.preventDefault();
        if (canSteer) onSteer();
        else if (!running && !stopping && canSubmit) onSubmit();
      }}
    >
      <label className="sr-only" htmlFor="task">
        {hasTurns ? "继续对话" : "开始对话"}
      </label>

      {attachments.length > 0 && (
        <div className="mb-2 flex flex-wrap gap-2">
          {attachments.map((attachment, index) => (
            <div
              key={attachment.previewUrl}
              className="relative overflow-hidden rounded-[10px] border border-[#d9dbd3] bg-[#fcfcf9]"
            >
              <ImagePreview
                src={attachment.previewUrl}
                name={attachment.name}
                className="block focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[#176b4d]"
              >
                <img
                  src={attachment.previewUrl}
                  alt={attachment.name}
                  className="block h-[72px] w-[96px] object-cover"
                />
              </ImagePreview>
              <span className="pointer-events-none absolute inset-x-0 bottom-0 truncate bg-[rgba(20,32,27,0.62)] px-1 py-0.5 text-[10px] text-white">
                {attachment.name}
              </span>
              <button
                type="button"
                aria-label={`移除 ${attachment.name}`}
                className="absolute right-1 top-1 cursor-pointer rounded-full bg-[rgba(20,32,27,0.72)] p-1 text-white hover:bg-[#a33d35]"
                onClick={() => onRemoveAttachment(index)}
              >
                <X className="size-3" aria-hidden="true" />
              </button>
            </div>
          ))}
        </div>
      )}

      <div className="relative">
        <textarea
          className="mb-2 block w-full resize-none rounded-xl border border-[#d9dbd3] bg-[#fcfcf9] pl-3.5 pr-10 py-2 leading-[1.5] text-[#14201b] outline-none focus:border-[#3f896e] focus:shadow-[0_0_0_3px_rgba(63,137,110,0.12)] disabled:bg-[#f4f4f0] disabled:text-[#69736d]"
          id="task"
          value={input}
          onChange={(event) => onInputChange(event.target.value)}
          placeholder={running
            ? "运行中可以插话，会在下一步生效"
            : "例如：继续分析刚才提到的第二个模块"}
          rows={expanded ? 8 : 2}
          disabled={!hasConversation || projectSelecting}
        />
        <button
          type="button"
          className="absolute right-1.5 top-1.5 flex size-7 items-center justify-center rounded-lg text-[#8a938d] hover:bg-[#eef0eb] hover:text-[#3c4741] disabled:cursor-not-allowed disabled:opacity-45"
          aria-label={expanded ? "收起输入框" : "展开输入框"}
          aria-expanded={expanded}
          title={expanded ? "收起输入框" : "展开输入框"}
          onClick={() => setExpanded((current) => !current)}
          disabled={!hasConversation || projectSelecting}
        >
          {expanded
            ? <Minimize2 className="size-4" aria-hidden="true" />
            : <Maximize2 className="size-4" aria-hidden="true" />}
        </button>
      </div>

      <div className="flex items-center justify-between">
        <span className="inline-flex items-center gap-2 text-[13px] text-[#69736d]">
          <span
            className={`size-2 rounded-full ${statusDotClasses[status]}`}
            aria-hidden="true"
          />
          {statusLabels[status]}
          <span className="sr-only">图片入口状态</span>
          <AddImageButton
            disabled={imageEntryDisabled}
            unsupported={supportsImageInput !== true}
            onSelect={onSelectImages}
          />
        </span>
        {running || stopping ? (
          <span className="flex items-center gap-2">
            {hasPendingInteraction && !stopping && (
              <span className="text-xs text-[#a5650d]">
                将在当前确认处理后生效
              </span>
            )}
            <button
              type="submit"
              className="min-w-[80px] cursor-pointer rounded-full bg-[#176b4d] px-4 py-1.5 font-bold text-white hover:bg-[#0d593d] disabled:cursor-not-allowed disabled:opacity-45"
              disabled={!canSteer}
            >
              插话
            </button>
            <button
              type="button"
              className="min-w-[80px] cursor-pointer rounded-full border border-[#d4d7d0] bg-[#f7f7f3] px-4 py-1.5 font-bold text-[#3c4741] hover:bg-[#edede8]"
              onClick={onStop}
              disabled={!canControlRun || stopping}
            >
              {stopping ? "正在停止…" : "停止"}
            </button>
          </span>
        ) : (
          <button
            type="submit"
            className="min-w-[80px] cursor-pointer rounded-full bg-[#176b4d] px-4 py-1.5 font-bold text-white hover:bg-[#0d593d] disabled:cursor-not-allowed disabled:opacity-45"
            disabled={!canSubmit}
          >
            {readingAttachments ? "读取图片中…" : "发送"}
          </button>
        )}
      </div>
    </form>
  );
}

function AddImageButton({
  disabled,
  unsupported,
  onSelect,
}: {
  disabled: boolean;
  unsupported: boolean;
  onSelect: (files: readonly File[]) => void;
}) {
  return (
    <>
      <input
        type="file"
        id="attachment-picker"
        accept="image/jpeg,image/png"
        multiple
        className="sr-only"
        disabled={disabled}
        onChange={(event) => {
          const files = Array.from(event.target.files ?? []);
          if (files.length > 0) onSelect(files);
          event.target.value = "";
        }}
      />
      <label
        htmlFor="attachment-picker"
        title={unsupported ? "当前模型不支持图片输入" : "添加图片"}
        className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-bold ${
          disabled
            ? "cursor-not-allowed border-[#d4d7d0] bg-[#f7f7f3] text-[#a2aaa5]"
            : "cursor-pointer border-[#b3c4ba] bg-[#eaf3ed] text-[#204f3d] hover:bg-[#ddebe1]"
        }`}
      >
        <ImagePlus className="size-3.5" aria-hidden="true" />
        添加图片
      </label>
    </>
  );
}
