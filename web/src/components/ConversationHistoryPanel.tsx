import { useEffect, useRef, useState, type ReactNode } from "react";
import { useNavigate } from "react-router-dom";

import { subAgentDescription } from "../conversation-state";
import { useConversationFork } from "../hooks/useConversationFork";
import type { useConversationLoader } from "../hooks/useConversationLoader";
import type { useConversationRun } from "../hooks/useConversationRun";
import type { ConversationDetail } from "../run-client";
import { ConversationForkBar } from "./ConversationForkBar";
import { ConversationThread } from "./ConversationThread";
import { ConversationTreeDrawer } from "./ConversationTreeDrawer";
import { FinishForkDialog } from "./FinishForkDialog";
import { ForkDialog } from "./ForkDialog";
import { ScrollToBottomArea } from "./ScrollToBottomArea";
import { SubAgentDrawer } from "./SubAgentDrawer";
import { UsageSummary } from "./UsageSummary";
import { surfaceClasses } from "./view-styles";

/** 会话历史及其分叉、会话树和子任务详情。切换会话时保留容器，等父会话加载后定位。 */
export function ConversationHistoryPanel({
  loader,
  run,
  onNavigate,
  onConversationChanged,
  children,
}: {
  loader: ReturnType<typeof useConversationLoader>;
  run: ReturnType<typeof useConversationRun>;
  onNavigate: (id: string) => void;
  onConversationChanged: (rootId: string) => void;
  children: ReactNode;
}) {
  const navigate = useNavigate();
  const { conversation } = loader;
  const running = run.status === "running";
  const fork = useConversationFork({
    detail: conversation,
    running,
    navigate,
    reload: loader.reload,
    setRedirectNotice: loader.setRedirectNotice,
    onConversationChanged,
  });
  const [treeOpen, setTreeOpen] = useState(false);
  const pendingLocation = useRef<ConversationDetail["fork"]>(null);

  function locateForkPoint(): void {
    if (!conversation?.fork) return;
    pendingLocation.current = conversation.fork;
    onNavigate(conversation.fork.parentId);
  }

  useEffect(() => {
    const location = pendingLocation.current;
    if (!location || !conversation) return;
    pendingLocation.current = null;
    if (conversation.id !== location.parentId) return;

    // 分叉点可能在父会话折叠的继承区内，先展开再滚动。
    const target = document.getElementById(`fork-anchor-${location.forkSeq}`);
    const details = target?.closest(".conversation-inheritance");
    if (details instanceof HTMLDetailsElement) details.open = true;
    target?.scrollIntoView({ block: "center" });
  }, [conversation]);

  /** 打开的子 Run 抽屉；同一时间只开一个。 */
  const [openSubAgent, setOpenSubAgent] =
    useState<{ turnId: string; toolCallId: string } | null>(null);
  const openSubAgentTurn = openSubAgent === null
    ? undefined
    : run.state.turns.find((turn) => turn.id === openSubAgent.turnId);
  const openSubAgentRun = openSubAgent === null
    ? undefined
    : openSubAgentTurn?.subAgentRuns[openSubAgent.toolCallId];

  return (
    <>
      <ScrollToBottomArea>
        {loader.notice !== undefined && (
          <div
            className={`${surfaceClasses} mb-[18px] rounded-[18px] border-[#cfd9cd] bg-[#f2f6ef] p-[18px] text-sm text-[#405048] max-[600px]:rounded-[14px]`}
            role="status"
          >
            {loader.notice}
          </div>
        )}
        {loader.error !== undefined && (
          <div
            className={`${surfaceClasses} mb-[18px] rounded-[18px] border-[#e1b9b4] p-[18px] text-sm text-[#a33d35] max-[600px]:rounded-[14px]`}
            role="alert"
          >
            {loader.error}
          </div>
        )}
        {loader.loading && (
          <div
            className={`${surfaceClasses} mb-[18px] rounded-[18px] p-[18px] text-sm text-[#69736d] max-[600px]:rounded-[14px]`}
          >
            正在恢复会话…
          </div>
        )}

        {children}

        {run.state.usage.calls > 0 && (
          <UsageSummary
            usage={run.state.usage}
            scope="conversation"
            className={`${surfaceClasses} mb-[18px] rounded-[18px] px-[18px] py-3 max-[600px]:rounded-[14px]`}
          />
        )}

        {conversation !== null && (
          <>
            <ConversationForkBar
              conversation={conversation}
              running={running}
              onNavigate={onNavigate}
              onOpenTree={() => {
                setTreeOpen(true);
                void loader.reload();
              }}
              onFork={fork.openForkDialog}
              onFinish={fork.openFinishDialog}
              onLocateForkPoint={locateForkPoint}
            />
            <section className="mb-[18px] space-y-[18px]" aria-label="对话记录">
              <ConversationThread
                conversation={conversation}
                turns={run.state.turns}
                running={running}
                interactionRequests={run.interactionRequests}
                onRespond={run.respond}
                onSelectFile={run.selectFile}
                onOpenSubAgent={(turnId, toolCallId) => setOpenSubAgent({ turnId, toolCallId })}
                onStopSubAgent={run.stopSubAgent}
                onFork={fork.openForkDialog}
              />
            </section>
          </>
        )}
      </ScrollToBottomArea>

      {conversation !== null && (
        <ConversationTreeDrawer
          conversation={conversation}
          open={treeOpen}
          onClose={() => setTreeOpen(false)}
          onNavigate={onNavigate}
        />
      )}
      <ForkDialog
        state={fork.forkDialog}
        onCancel={fork.closeForkDialog}
        onConfirm={fork.confirmFork}
      />
      <FinishForkDialog
        state={fork.finishDialog}
        running={running}
        onCancel={fork.closeFinishDialog}
        onChangeSummary={fork.changeSummary}
        onGenerate={fork.generateSummary}
        onCancelGenerate={fork.cancelGenerateSummary}
        onSubmit={fork.submitFinish}
      />
      {openSubAgent !== null &&
        openSubAgentTurn !== undefined &&
        openSubAgentRun !== undefined && (
          <SubAgentDrawer
            description={subAgentDescription(
              openSubAgentTurn,
              openSubAgent.toolCallId,
            )}
            run={openSubAgentRun}
            canRespond={openSubAgentTurn.run.status === "running"}
            interactionRequests={run.interactionRequests}
            onRespond={run.respond}
            onSelectFile={run.selectFile}
            onClose={() => setOpenSubAgent(null)}
            onStop={() => run.stopSubAgent(openSubAgent.toolCallId)}
          />
        )}
    </>
  );
}
