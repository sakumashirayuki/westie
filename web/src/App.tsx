import { useEffect, useRef, useState } from "react";
import {
  Navigate,
  Route,
  Routes,
  useNavigate,
  useParams,
} from "react-router-dom";

import { ProjectOpenDialog } from "./components/ProjectOpenDialog";
import { ConversationComposer } from "./components/ConversationComposer";
import { ConversationForkBar } from "./components/ConversationForkBar";
import { ConversationSidebarPanel } from "./components/ConversationSidebarPanel";
import { ConversationThread } from "./components/ConversationThread";
import { ConversationTreeDrawer } from "./components/ConversationTreeDrawer";
import { FeishuBindingDialog } from "./components/FeishuBindingDialog";
import { FinishForkDialog } from "./components/FinishForkDialog";
import { ForkDialog } from "./components/ForkDialog";
import { ScrollToBottomArea } from "./components/ScrollToBottomArea";
import { McpSettingsDialog } from "./components/McpSettingsDialog";
import { PendingInteractionDock } from "./components/PendingInteractionDock";
import { SubAgentDrawer } from "./components/SubAgentDrawer";
import { UsageSummary } from "./components/UsageSummary";
import { WorkspacePanel } from "./components/WorkspacePanel";
import { surfaceClasses } from "./components/view-styles";
import {
  chainAncestors,
  conversationRootId,
  isRootConversation,
} from "./conversation-tree";
import { subAgentDescription } from "./conversation-state";
import { useConversationFork } from "./hooks/useConversationFork";
import { useConversationList } from "./hooks/useConversationList";
import { useConversationLoader } from "./hooks/useConversationLoader";
import { useConversationRun } from "./hooks/useConversationRun";
import {
  broadcastConversationChanged,
  useConversationSync,
} from "./hooks/useConversationSync";
import { useRunActivity } from "./hooks/useRunActivity";
import { useMcpSettings } from "./hooks/useMcpSettings";
import { useProjectOpen } from "./hooks/useProjectOpen";
import { useLarkBinding } from "./hooks/useLarkBinding";
import { conversationDisplayName } from "./components/conversation-display-name";
import { buildOpenRequest } from "./project-open-state";
import { ArchivedPage } from "./components/ArchivedPage";
import type { ConversationDetail } from "./run-client";

export default function App() {
  return (
    <Routes>
      <Route path="/" element={<ConversationPage />} />
      <Route
        path="/conversations/:conversationId"
        element={<ConversationPage />}
      />
      <Route path="/archived" element={<ArchivedPage />} />
      <Route
        path="/archived/:conversationId"
        element={<ArchivedPage />}
      />
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  );
}

function ConversationPage() {
  const { conversationId } = useParams();
  const navigate = useNavigate();
  const catalog = useConversationList();
  // Run 收尾后要重新拉当前详情，才能拿到新的锚点、回传卡片与版本；开场消息在
  // 受理时落库，也要在同一处刷新，顶部「分叉」才能预览本轮开场。loader 在 run
  // 之后创建，用 ref 把回调接到 loader 上，避免两处互相依赖。
  const refreshDetailRef = useRef<() => void>(() => {});
  const run = useConversationRun(
    () => {
      catalog.refresh();
      refreshDetailRef.current();
    },
    () => refreshDetailRef.current(),
  );
  const loader = useConversationLoader({ conversationId, run, catalog });
  refreshDetailRef.current = loader.refreshDetail;
  const runActivity = useRunActivity();
  const mcp = useMcpSettings();
  // 删除确认弹窗开合由侧栏容器持有，这里同步一份用于禁用项目打开等操作。
  const [deletionOpen, setDeletionOpen] = useState(false);
  // 飞书绑定弹窗的目标会话、能力开关与状态机都内聚在 hook 内；绑定关系变化时
  // 本地同步列表徽标，解绑后无需等待下次列表刷新。
  const lark = useLarkBinding({
    onBindingChange: (conversationId, bound) =>
      catalog.setLarkBound(conversationId, bound),
  });
  const projectOpen = useProjectOpen({
    isBlocked: () => deletionOpen,
    onOpened: (conversation) => switchTo(conversation),
  });
  /** 打开的子 Run 抽屉；同一时间只开一个。 */
  const [openSubAgent, setOpenSubAgent] =
    useState<{ turnId: string; toolCallId: string } | null>(null);
  const openSubAgentTurn = openSubAgent === null
    ? undefined
    : run.state.turns.find((turn) => turn.id === openSubAgent.turnId);
  const openSubAgentRun = openSubAgent === null
    ? undefined
    : openSubAgentTurn?.subAgentRuns[openSubAgent.toolCallId];

  /** 打开新项目或删掉当前会话后，把页面切到给定会话（null 即首页）。 */
  function switchTo(detail: ConversationDetail | null): void {
    loader.show(detail);
    run.setInput("");
    if (detail === null) {
      run.reset();
      navigate("/", { replace: true });
      return;
    }
    // 只有根会话属于侧栏条目；切到子会话时由根条目保持选中。
    if (isRootConversation(detail)) catalog.upsert(detail);
    run.hydrate(detail);
    navigate(`/conversations/${encodeURIComponent(detail.id)}`);
  }

  function selectConversation(id: string): void {
    // 运行中允许切换会话：离开只断当前订阅，Run 继续跑。
    if (deletionOpen || id === conversationId) {
      return;
    }
    navigate(`/conversations/${encodeURIComponent(id)}`);
  }

  /** 跳到会话树上的某一层；先走路由，由加载器拉取详情。 */
  function navigateToConversation(id: string): void {
    if (deletionOpen) return;
    navigate(`/conversations/${encodeURIComponent(id)}`);
  }

  const { conversation } = loader;
  // 会话树、分叉与结束都作用在当前会话所属的根上：子会话的侧栏选中项保持为根。
  const currentRootId = conversationRootId(conversation, conversationId);
  const fork = useConversationFork({
    detail: conversation,
    reload: loader.reload,
    setRedirectNotice: loader.setRedirectNotice,
    running: run.status === "running",
    navigate: (path, options) => navigate(path, options),
    onConversationChanged: (rootId) => {
      // 分叉与结束成功后都会立刻跳到另一层会话，这里只需广播并刷新侧栏；
      // 目标会话的详情由路由切换重新拉取。
      broadcastConversationChanged(rootId);
      catalog.refresh();
    },
  });
  // 同源其他窗口的变更、窗口重新聚焦时重新拉取当前详情。
  useConversationSync({
    rootId: currentRootId,
    onRefresh: loader.reload,
  });
  const [treeOpen, setTreeOpen] = useState(false);
  /** 「定位分叉点」待滚动到的序号；父详情加载完成后执行。 */
  const pendingLocateSeq = useRef<number | null>(null);
  useEffect(() => {
    const seq = pendingLocateSeq.current;
    if (seq === null || conversation === null) return;
    pendingLocateSeq.current = null;
    // 继承区默认折叠：定位时先展开，再滚到对应序号。
    const target = document.getElementById(`fork-anchor-${seq}`);
    const details = target?.closest(".conversation-inheritance");
    if (details instanceof HTMLDetailsElement) details.open = true;
    target?.scrollIntoView({ block: "center" });
  }, [conversation]);
  // 切换、新建会话都不受当前 Run 限制；打开项目与删除彼此独占。
  const projectDialogOpen = projectOpen.state.status !== "closed";
  const busy = projectDialogOpen || deletionOpen;

  /**
   * 「定位分叉点」：先记下要定位的序号，再跳到直接父会话；父详情加载完成后由
   * 上方 effect 展开继承区并滚动到该序号的分叉点。
   */
  function locateForkPoint(): void {
    if (conversation === null) return;
    const parent = chainAncestors(conversation.chain, conversation.id).at(-1);
    const forkSeq = conversation.fork?.forkSeq;
    if (parent === undefined || forkSeq === undefined) return;
    pendingLocateSeq.current = forkSeq;
    navigateToConversation(parent.id);
  }

  return (
    <main className="h-dvh min-w-80 overflow-hidden bg-[radial-gradient(circle_at_15%_10%,rgba(255,255,255,0.85),transparent_28rem),linear-gradient(145deg,#f7f5ee_0%,#eeece3_100%)] font-sans text-[#14201b] antialiased max-[760px]:h-auto max-[760px]:min-h-dvh max-[760px]:overflow-visible">
      <div className="flex h-full w-full flex-col p-4 max-[760px]:h-auto max-[600px]:p-2.5 max-[600px]:pb-6">
        <div className="grid min-h-0 w-full flex-1 grid-cols-[270px_minmax(0,1fr)] items-stretch gap-[18px] min-[1120px]:grid-cols-[300px_minmax(0,1fr)] max-[760px]:grid-cols-1">
          <ConversationSidebarPanel
            catalog={catalog}
            selectedId={currentRootId ?? conversationId}
            onSelect={selectConversation}
            isOperationBlocked={() => projectDialogOpen}
            onDeletionDialogChange={setDeletionOpen}
            runActivities={runActivity.activities}
            isRunActive={(id) => runActivity.activities.has(id)}
            newConversationDisabled={projectDialogOpen}
            onBindLark={lark.capabilityEnabled ? lark.open : undefined}
            onNewConversation={() => void projectOpen.inspectDirectory()}
            activeNav={mcp.state.status === "closed" ? undefined : "mcp"}
            onOpenMcpSettings={mcp.open}
            onShowArchived={() => navigate("/archived")}
            projectActions={{
              newConversationDisabled: projectDialogOpen,
              onNewConversationInProject: (project) => {
                projectOpen.openProject(project);
              },
            }}
            onDeleted={(deletedId) => {
              if (deletedId === conversationId) switchTo(null);
            }}
            onArchived={(archivedId) => {
              // 若归档的正是当前选中的会话，按产品方案切到该会话的只读详情。
              if (archivedId === conversationId) {
                navigate(`/archived/${encodeURIComponent(archivedId)}`, {
                  replace: true,
                });
              }
            }}
            onMissing={(missingId) => {
              if (missingId === conversationId) switchTo(null);
            }}
          />
          <div className="flex min-h-0 min-w-0 flex-col">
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

              <WorkspacePanel
                conversation={conversation}
                openingDisabled={busy}
                opening={projectOpen.state.status === "submitting"}
                onOpenProject={() => void projectOpen.inspectDirectory()}
              />

              {run.state.usage.calls > 0 && (
                <UsageSummary
                  usage={run.state.usage}
                  scope="conversation"
                  className={`${surfaceClasses} mb-[18px] rounded-[18px] px-[18px] py-3 max-[600px]:rounded-[14px]`}
                />
              )}

              {conversation !== null && (
                <ConversationForkBar
                  conversation={conversation}
                  running={run.status === "running"}
                  onNavigate={navigateToConversation}
                  onOpenTree={() => {
                    setTreeOpen(true);
                    void loader.reload();
                  }}
                  onFork={() => {
                    if (conversation.defaultForkSeq !== null) {
                      fork.openForkDialog(conversation.defaultForkSeq);
                    }
                  }}
                  onFinish={fork.openFinishDialog}
                  onLocateForkPoint={locateForkPoint}
                />
              )}

              {conversation !== null && (
                <section
                  className="mb-[18px] space-y-[18px]"
                  aria-label="对话记录"
                >
                  <ConversationThread
                    conversation={conversation}
                    turns={run.state.turns}
                    running={run.status === "running"}
                    interactionRequests={run.interactionRequests}
                    onRespond={run.respond}
                    onSelectFile={run.selectFile}
                    onOpenSubAgent={(turnId, toolCallId) =>
                      setOpenSubAgent({ turnId, toolCallId })}
                    onStopSubAgent={(toolCallId) =>
                      run.stopSubAgent(toolCallId)}
                    onFork={fork.openForkDialog}
                  />
                </section>
              )}
            </ScrollToBottomArea>

            {conversation !== null && (
              <ConversationTreeDrawer
                conversation={conversation}
                open={treeOpen}
                onClose={() => setTreeOpen(false)}
                onNavigate={navigateToConversation}
              />
            )}

            <ForkDialog
              state={fork.forkDialog}
              onCancel={fork.closeForkDialog}
              onConfirm={() => void fork.confirmFork()}
            />

            <FinishForkDialog
              state={fork.finishDialog}
              running={run.status === "running"}
              onCancel={fork.closeFinishDialog}
              onChangeSummary={fork.changeSummary}
              onGenerate={() => void fork.generateSummary()}
              onCancelGenerate={fork.cancelGenerateSummary}
              onSubmit={(action) => void fork.submitFinish(action)}
            />

            <ProjectOpenDialog
              state={projectOpen.state}
              onCancel={() => projectOpen.dispatch({ type: "close" })}
              onInspect={() => void projectOpen.inspectDirectory()}
              onModeChange={(executionMode) =>
                projectOpen.dispatch({ type: "select_mode", executionMode })}
              onFullAccessConfirmationChange={(confirmed) =>
                projectOpen.dispatch({ type: "confirm_full_access", confirmed })}
              onChoiceChange={(choice) =>
                projectOpen.dispatch({ type: "select_choice", choice })}
              onBaseBranchChange={(base) =>
                projectOpen.dispatch({ type: "select_base_branch", ...base })}
              onBranchChange={(branch) =>
                projectOpen.dispatch({ type: "select_new_branch", branch })}
              onSelectCreateMode={(createMode) =>
                projectOpen.dispatch({ type: "select_create_mode", createMode })}
              onSubmit={() => void projectOpen.submit(buildOpenRequest)}
            />

            <McpSettingsDialog
              state={mcp.state}
              dispatch={mcp.dispatch}
              onRetryLoad={mcp.open}
              onProbe={(draft) => void mcp.probe(draft)}
              onSave={() => void mcp.save()}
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
            {run.subAgentStopError !== undefined && (
              <p className="mb-2.5 rounded-[9px] border border-[#e1b9b4] bg-[#fff5f3] px-3 py-2 text-xs text-[#a33d35]" role="alert">
                {run.subAgentStopError}
              </p>
            )}
            {run.attachmentFailures.length > 0 && (
              <div className="mb-2.5 rounded-[9px] border border-[#e1b9b4] bg-[#fff5f3] px-3 py-2 text-xs text-[#a33d35]" role="alert">
                <ul className="list-disc pl-4">
                  {run.attachmentFailures.map((failure) => (
                    <li key={failure}>{failure}</li>
                  ))}
                </ul>
              </div>
            )}

            <PendingInteractionDock
              interactions={run.pendingInteractions}
              interactionRequests={run.interactionRequests}
              onRespond={run.respond}
              onSelectFile={run.selectFile}
            />

            {lark.target !== null && lark.capabilityEnabled && (
              <FeishuBindingDialog
                open={lark.state.status !== "loading"}
                conversationName={conversationDisplayName(lark.target)}
                lark={lark}
                onClose={lark.close}
              />
            )}

            <ConversationComposer
              input={run.input}
              status={run.status}
              hasConversation={conversation !== null}
              hasTurns={run.state.turns.length > 0}
              projectSelecting={
                projectOpen.state.status === "submitting" || deletionOpen
              }
              canControlRun={run.canSteer}
              hasPendingInteraction={run.pendingInteractions.length > 0}
              supportsImageInput={conversation?.supportsImageInput}
              attachments={run.attachments}
              readingAttachments={run.readingAttachments}
              onInputChange={run.setInput}
              onSubmit={() => {
                if (conversation !== null) {
                  run.start(
                    conversation.id,
                    projectOpen.state.status === "submitting",
                  );
                }
              }}
              onSteer={() => void run.steer()}
              onStop={run.stop}
              onSelectImages={run.selectImages}
              onRemoveAttachment={run.removeAttachment}
              isStopping={run.isStopping}
            />
          </div>
        </div>
      </div>
    </main>
  );
}
