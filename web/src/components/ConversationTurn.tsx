import type { ConversationTurnState } from "../conversation-state";
import type {
  InteractionRequestMap,
  InteractionResponder,
  WorkspaceGrantSelector,
} from "../interaction-ui";
import { AttachmentThumbnails } from "./AttachmentThumbnails";
import { RunResult } from "./RunResult";
import { RunTrace } from "./RunTrace";
import { SteeringMessages } from "./SteeringMessages";
import { SubAgentList } from "./SubAgentList";
import { latestTodo, TodoList } from "./TodoList";
import { statusLabels, surfaceClasses } from "./view-styles";

export function ConversationTurn({
  turn,
  number,
  interactionRequests,
  onRespond,
  onSelectFile,
  onOpenSubAgent,
  onStopSubAgent,
  forkSeq,
  onFork,
}: {
  turn: ConversationTurnState;
  number: number;
  interactionRequests: InteractionRequestMap;
  onRespond: InteractionResponder;
  onSelectFile: WorkspaceGrantSelector;
  onOpenSubAgent?: (toolCallId: string) => void;
  onStopSubAgent?: (toolCallId: string) => void;
  /** 该轮末尾可作为分叉点时的序号；未传表示不提供历史分叉入口。 */
  forkSeq?: number;
  /** 点击「从此处分叉」；分叉点序号由调用方决定。 */
  onFork?: (forkSeq: number) => void;
}) {
  const todo = latestTodo(turn.run.steps);
  return (
    <article className={`${surfaceClasses} overflow-hidden rounded-[18px]`}>
      <div
        id={turn.openingSeq === undefined ? undefined : `fork-anchor-${turn.openingSeq}`}
        className="border-b border-[rgba(20,32,27,0.09)] px-[22px] py-[17px]"
      >
        <div className="mb-2 flex items-center justify-between gap-2">
          <span className="font-mono text-xs font-bold tracking-[0.08em] text-[#657068]">
            TURN {number}
          </span>
          <span className="flex items-center gap-2 text-xs text-[#69736d]">
            {forkSeq !== undefined && onFork !== undefined && (
              <button
                type="button"
                className="cursor-pointer text-[#276c53] underline-offset-2 hover:underline"
                onClick={() => onFork(forkSeq)}
              >
                从此处分叉
              </button>
            )}
            <span>{statusLabels[turn.run.status]}</span>
          </span>
        </div>
        <p className="leading-[1.65] whitespace-pre-wrap">{turn.userMessage}</p>
        {turn.attachments.length > 0 && (
          <AttachmentThumbnails
            attachments={turn.attachments}
            conversationId={turn.conversationId}
          />
        )}
        <SteeringMessages messages={turn.run.steeringMessages} />
        {todo !== undefined && <TodoList list={todo} />}
      </div>
      <div className="px-[22px] py-[19px]">
        <RunResult run={turn.run} />
        {turn.run.waitingForSubAgents && (
          <p className="mt-3 text-sm text-[#a5650d]" role="status">等待子任务完成…</p>
        )}
        {Object.keys(turn.subAgentRuns).length > 0 && (
            <SubAgentList turn={turn} onOpen={onOpenSubAgent} onStop={onStopSubAgent} />
          )}
        {turn.run.steps.length > 0 && (
          <RunTrace
            steps={turn.run.steps}
            canRespond={turn.run.status === "running"}
            interactionRequests={interactionRequests}
            onRespond={onRespond}
            onSelectFile={onSelectFile}
            onOpenSubAgent={onOpenSubAgent}
            onStopSubAgent={onStopSubAgent}
          />
        )}
      </div>
    </article>
  );
}
