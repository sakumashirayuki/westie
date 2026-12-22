import type { IncomingMessage, ServerResponse } from "node:http";

import { Inject, Injectable } from "@nestjs/common";
import { z } from "zod";

import {
  ConversationOpenService,
  type OpenWorkspaceRequest as WorkspaceRequest,
} from "../application/conversation-open-service.js";
import { GitRepositoryError } from "../application/git-project-service.js";
import { ProjectDirectoryUnavailableError } from "../application/project-inspection.js";
import type { ProjectInspection } from "../application/project-inspection.js";
import type { SelectionTokenStore } from "../application/project-selection-tokens.js";
import type { HostDirectoryPicker } from "../infrastructure/host-file-picker.js";

import { watchClientDisconnect } from "./client-disconnect.js";
import {
  ApiException, fullAccessRequiresLoopback, retryableSelectionError, untrustedFullAccessOrigin,
} from "./http-response.js";
import { ALLOWED_ORIGIN, FULL_ACCESS_AVAILABLE, WORKSPACE_SELECTION } from "./http.tokens.js";
import { evaluateFullAccessRequest } from "./origin-policy.js";
import { parseJsonRequest } from "./request-json.js";

export interface WorkspaceSelection {
  readonly selectionTokens: SelectionTokenStore;
  readonly projectInspection: ProjectInspection;
  readonly hostDirectoryPicker?: HostDirectoryPicker;
}

const inspectSchema = z.strictObject({
  action: z.literal("inspect"),
});

const openSchema = z.strictObject({
  projectKey: z.string().min(1).max(4096).optional(),
  selectionToken: z.string().min(1).max(512).optional(),
  executionMode: z.enum(["workspace_sandbox", "full_access"]),
  workspace: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("main") }),
    z.strictObject({
      kind: z.literal("existing_worktree"),
      path: z.string().min(1).max(4096),
    }),
    z.strictObject({
      kind: z.literal("new_worktree"),
      /**
       * 起点位置：`local` 用本机已有的本地分支，`remote` 用 `baseRemote` 上的
       * 分支并在创建前 fetch。省略时按 `local` 处理，兼容旧客户端。
       */
      baseRefKind: z.enum(["local", "remote"]).optional(),
      baseBranch: z.string().min(1).max(255),
      baseRemote: z.string().min(1).max(255).optional(),
      branch: z.string().min(1).max(255),
      /** true 时检出已存在的本地分支 `branch`，而不是创建新分支。 */
      checkoutExisting: z.boolean().optional(),
      operationId: z.uuid(),
    }),
    z.strictObject({ kind: z.literal("selected_directory") }),
    z.strictObject({ kind: z.literal("directory") }),
  ]),
});

/** 目录选择与会话创建接口。 */
@Injectable()
export class WorkspaceProjectsRoutes {
  constructor(
    @Inject(WORKSPACE_SELECTION) private readonly selection: WorkspaceSelection | undefined,
    @Inject(ConversationOpenService) private readonly openService: ConversationOpenService | undefined,
    @Inject(ALLOWED_ORIGIN) private readonly allowedOrigin: string | undefined,
    @Inject(FULL_ACCESS_AVAILABLE) private readonly fullAccessAvailable: boolean,
  ) {}

  /**
   * 只选择并识别目录：打开宿主选择器、校验路径、识别 Git 项目并签发选择
   * 令牌。不初始化运行环境，也不创建会话。
   */
  async inspectSelectedDirectory(
    request: IncomingMessage,
    body: unknown,
    response: ServerResponse,
  ) {
    const parsed = inspectSchema.safeParse(body);
    if (!parsed.success) {
      throw new ApiException({
        status: 422,
        code: "INVALID_REQUEST",
        message: "Request body does not match the schema.",
      });
    }
    const { hostDirectoryPicker, projectInspection, selectionTokens } =
      this.selection ?? {};
    if (
      hostDirectoryPicker === undefined ||
      projectInspection === undefined ||
      selectionTokens === undefined
    ) {
      throw new ApiException({
        status: 501,
        code: "HOST_DIRECTORY_PICKER_UNAVAILABLE",
        message: "The host directory picker is unavailable.",
      });
    }

    // 关闭页面、刷新或断网时中止目录选择器与随后的 Git 识别。
    const watcher = watchClientDisconnect(request, response);
    try {
      const selection = await hostDirectoryPicker.pickDirectory(watcher.signal);
      if (selection.status === "cancelled") {
        throw retryableSelectionError(
          "HOST_DIRECTORY_PICKER_CANCELLED",
          "Directory selection was cancelled.",
        );
      }
      const identity = await projectInspection.inspectSelectedDirectory(
        selection.path,
        watcher.signal,
      );
      if (watcher.signal.aborted) return;
      const selectionToken = selectionTokens.issue({
        selectedPath: identity.selectedPath,
        checkout: identity.checkout,
      });
      return {
        projectKey: identity.assignment?.projectKey ?? null,
        projectType: identity.checkout === null
          ? identity.assignment === null
            ? "unknown"
            : "directory"
          : "git",
        selectedPath: identity.selectedPath,
        selectedCheckoutRoot: identity.checkout?.checkoutRoot ?? null,
        mainWorkspace: identity.assignment?.projectRoot ?? null,
        selectionKind: selectionKindOf(identity),
        selectionToken,
        ...(identity.failureReason === null
          ? {}
          : { unavailableReason: identity.failureReason }),
      };
    } catch (error) {
      if (watcher.signal.aborted) return;
      if (error instanceof ApiException) throw error;
      if (error instanceof ProjectDirectoryUnavailableError) {
        throw retryableSelectionError(
          "WORKSPACE_SELECTION_INVALID",
          "Selected directory is unavailable.",
        );
      }
      if (error instanceof GitRepositoryError) {
        throw new ApiException({
          status: 503,
          code: "PROJECT_INSPECTION_UNAVAILABLE",
          message: error.message,
          retryable: true,
        });
      }
      throw new ApiException({
        status: 500,
        code: "HOST_DIRECTORY_PICKER_FAILED",
        message: "Could not open the host directory picker.",
      });
    } finally {
      watcher.release();
    }
  }

  async openConversation(request: IncomingMessage, response: ServerResponse) {
    const parsed = await parseJsonRequest(request, openSchema, {
      code: "INVALID_REQUEST",
      message: "Request body does not match the schema.",
    });
    if (!parsed.ok) throw new ApiException(parsed.error);
    const body = parsed.data;
    const service = this.openService;
    if (service === undefined) {
      throw new ApiException({
        status: 501,
        code: "WORKSPACE_SELECTION_UNAVAILABLE",
        message: "Opening a conversation is unavailable.",
      });
    }

    // 与旧的选择接口一致：Full Access 要求可用且来源可信，再解析项目。
    const accessDecision = evaluateFullAccessRequest(
      body.executionMode,
      this.fullAccessAvailable,
      request,
      this.allowedOrigin,
    );
    if (accessDecision === "requires_loopback") {
      throw fullAccessRequiresLoopback();
    }
    if (accessDecision === "untrusted_origin") {
      throw untrustedFullAccessOrigin();
    }
    const openRequest = {
      executionMode: body.executionMode,
      ...(body.projectKey === undefined ? {} : { projectKey: body.projectKey }),
      ...(body.selectionToken === undefined
        ? {}
        : { selectionToken: body.selectionToken }),
      workspace: withBaseRefKind(body.workspace),
    };

    // 客户端断开时中止本次 Git 操作并等待进程退出；中断的创建按需要检查落库。
    const watcher = watchClientDisconnect(request, response);
    try {
      const result = await service.open(openRequest, watcher.signal);
      if (result.kind === "conversation") {
        return result.conversation;
      }
      if (result.kind === "in_progress") {
        throw new ApiException({
          status: 409,
          code: "WORKTREE_OPERATION_IN_PROGRESS",
          message: "该 worktree 正在创建中，请稍后查询结果。",
          retryable: true,
        });
      }
      throw new ApiException({
        status: 500,
        code: "WORKTREE_NEEDS_INSPECTION",
        message: "worktree 创建没有完成，请检查目标目录与分支。",
        retryable: false,
      }, {
        operation: {
          operationId: result.operationId,
          status: result.status,
          targetPath: result.targetPath,
          branch: result.branch,
          reason: result.reason,
        },
      });
    } catch (error) {
      if (watcher.signal.aborted) return;
      throw error;
    } finally {
      watcher.release();
    }
  }
}

/**
 * `selectionKind` 描述用户选中的位置：主工作目录根、已有 worktree 根、
 * checkout 内子目录、普通目录，或 Git 信息不可用。
 */
function selectionKindOf(
  identity: Awaited<ReturnType<ProjectInspection["inspectSelectedDirectory"]>>,
): "main" | "worktree" | "subdirectory" | "directory" | "unknown" {
  if (identity.checkout === null) {
    return identity.assignment === null ? "unknown" : "directory";
  }
  const { project, checkoutRoot } = identity.checkout;
  if (identity.selectedPath !== checkoutRoot) return "subdirectory";
  if (checkoutRoot === project.mainWorkspace) return "main";
  return "worktree";
}

/**
 * 补齐 `new_worktree` 的起点位置：省略 `baseRefKind` 的旧请求按本地分支处理。
 * `baseRemote` 与 `baseRefKind` 的搭配由服务层校验，这里只补默认值。
 */
function withBaseRefKind(
  workspace: z.infer<typeof openSchema>["workspace"],
): WorkspaceRequest {
  if (workspace.kind !== "new_worktree") return workspace;
  return {
    ...workspace,
    baseRefKind: workspace.baseRefKind ?? "local",
  };
}
