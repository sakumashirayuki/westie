import { useState } from "react";
import {
  Navigate,
  Route,
  Routes,
  useNavigate,
  useParams,
} from "react-router-dom";

import { ProjectOpenDialog } from "./components/ProjectOpenDialog";
import { ConversationComposer } from "./components/ConversationComposer";
import { ConversationHistoryPanel } from "./components/ConversationHistoryPanel";
import { ConversationSidebarPanel } from "./components/ConversationSidebarPanel";
import { FeishuBindingDialog } from "./components/FeishuBindingDialog";
import { McpSettingsDialog } from "./components/McpSettingsDialog";
import { PendingInteractionDock } from "./components/PendingInteractionDock";
import { WorkspacePanel } from "./components/WorkspacePanel";
import { conversationRootId, isRootConversation } from "./conversation-tree";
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
  const run = useConversationRun(
    () => {
      catalog.refresh();
      void loader.refreshDetail();
    },
    () => void loader.refreshDetail(),
  );
  const loader = useConversationLoader({ conversationId, run, catalog });
  const { conversation } = loader;
  const rootId = conversationRootId(conversation, conversationId);
  useConversationSync({ rootId, onRefresh: loader.reload });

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

  // 切换、新建会话都不受当前 Run 限制；打开项目与删除彼此独占。
  const projectDialogOpen = projectOpen.state.status !== "closed";
  const busy = projectDialogOpen || deletionOpen;

  return (
    <main className="h-dvh min-w-80 overflow-hidden bg-[radial-gradient(circle_at_15%_10%,rgba(255,255,255,0.85),transparent_28rem),linear-gradient(145deg,#f7f5ee_0%,#eeece3_100%)] font-sans text-[#14201b] antialiased max-[760px]:h-auto max-[760px]:min-h-dvh max-[760px]:overflow-visible">
      <div className="flex h-full w-full flex-col p-4 max-[760px]:h-auto max-[600px]:p-2.5 max-[600px]:pb-6">
        <div className="grid min-h-0 w-full flex-1 grid-cols-[270px_minmax(0,1fr)] items-stretch gap-[18px] min-[1120px]:grid-cols-[300px_minmax(0,1fr)] max-[760px]:grid-cols-1">
          <ConversationSidebarPanel
            catalog={catalog}
            selectedId={rootId}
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
            <ConversationHistoryPanel
              loader={loader}
              run={run}
              onNavigate={selectConversation}
              onConversationChanged={(changedRootId) => {
                broadcastConversationChanged(changedRootId);
                catalog.refresh();
              }}
            >
              <WorkspacePanel
                conversation={conversation}
                openingDisabled={busy}
                opening={projectOpen.state.status === "submitting"}
                onOpenProject={() => void projectOpen.inspectDirectory()}
              />
            </ConversationHistoryPanel>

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
