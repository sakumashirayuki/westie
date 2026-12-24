import type { IncomingMessage, ServerResponse } from "node:http";

import { All, Controller, Get, HttpCode, Inject, NotFoundException, Param, Post, Req, Res } from "@nestjs/common";

import { z } from "zod";

import {
  ConversationOpenService,
  type OpenWorkspaceRequest as WorkspaceRequest,
} from "../../application/conversation-open-service.js";
import { GitRepositoryError } from "../../application/git-project-service.js";
import { ProjectDirectoryUnavailableError } from "../../application/project-inspection.js";
import type { ProjectInspection } from "../../application/project-inspection.js";
import { DirectorySelectionError, type ProjectQueryTarget, WorkspaceService } from "../../application/workspace-service.js";

import { watchClientDisconnect } from "../shared/client-disconnect.js";
import {
  ApiException, MethodNotAllowed, fullAccessRequiresLoopback, retryableSelectionError, untrustedFullAccessOrigin,
} from "../shared/http-response.js";
import { ALLOWED_ORIGIN, FULL_ACCESS_AVAILABLE } from "../http.tokens.js";
import { evaluateFullAccessRequest } from "../shared/origin-policy.js";
import { parseJsonRequest, readJsonBody } from "../shared/request-json.js";

import { TrustedOrigin } from "../shared/trusted-origin.guard.js";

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

const selectPath = "conversations\\:select-workspace";
const openPath = "conversations\\:open";
const projectReads = ["projects/worktrees", "projects/branches", "worktree-operations/:operationId"];

@Controller("v1/agent")
export class WorkspaceController {
  constructor(
    @Inject(WorkspaceService) private readonly workspace: WorkspaceService | undefined,
    @Inject(ConversationOpenService) private readonly openService: ConversationOpenService | undefined,
    @Inject(ALLOWED_ORIGIN) private readonly allowedOrigin: string | undefined,
    @Inject(FULL_ACCESS_AVAILABLE) private readonly fullAccessAvailable: boolean,
  ) {}

  @Post(selectPath)
  @HttpCode(200)
  @TrustedOrigin("This origin cannot open a host directory picker.")
  async selectWorkspace(
    @Req() request: IncomingMessage,
    @Res({ passthrough: true }) response: ServerResponse,
  ) {
    const read = await readJsonBody(request);
    if (!read.ok) throw new ApiException(read.error);
    if (!inspectSchema.safeParse(read.body).success) {
      throw new ApiException({
        status: 422, code: "INVALID_REQUEST", message: "Request body does not match the schema.",
      });
    }
    const watcher = watchClientDisconnect(request, response);
    try {
      if (!this.workspace) throw new DirectorySelectionError("HOST_DIRECTORY_PICKER_UNAVAILABLE");
      const { identity, selectionToken } = await this.workspace.selectWorkspace(watcher.signal);
      let projectType = "git";
      if (!identity.checkout) projectType = identity.assignment ? "directory" : "unknown";
      return {
        projectKey: identity.assignment?.projectKey ?? null,
        projectType,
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
      if (error instanceof DirectorySelectionError) {
        if (error.code === "HOST_DIRECTORY_PICKER_CANCELLED") {
          throw retryableSelectionError(error.code, "Directory selection was cancelled.");
        }
        throw new ApiException({
          status: 501, code: error.code, message: "The host directory picker is unavailable.",
        });
      }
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

  @All(selectPath)
  rejectSelect() {
    throw new MethodNotAllowed("POST");
  }

  @Post(openPath)
  @TrustedOrigin("This origin cannot open a conversation.")
  async open(
    @Req() request: IncomingMessage,
    @Res({ passthrough: true }) response: ServerResponse,
  ) {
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

  @All(openPath)
  rejectOpen() {
    throw new MethodNotAllowed("POST, OPTIONS");
  }

  @Get("projects/worktrees")
  @TrustedOrigin("This origin cannot list project worktrees.")
  async worktrees(@Req() request: IncomingMessage) {
    const { projectKey, mainWorkspace, worktrees } = await this.describe(request);
    return { projectKey, mainWorkspace, worktrees };
  }

  @Get("projects/branches")
  @TrustedOrigin("This origin cannot list project branches.")
  async branches(@Req() request: IncomingMessage) {
    return (await this.describe(request)).branches;
  }

  @Get("worktree-operations/:operationId")
  @TrustedOrigin("This origin cannot inspect a worktree operation.")
  async operation(@Param("operationId") id: string) {
    const operation = await this.openService?.inspectOperation(id);
    if (operation === undefined) throw new NotFoundException();
    return operation;
  }

  @All(projectReads)
  rejectWrite() {
    throw new MethodNotAllowed("GET, HEAD, OPTIONS");
  }

  private async describe(request: IncomingMessage) {
    const service = this.workspace;
    if (service === undefined) {
      throw new ApiException({
        status: 501,
        code: "PROJECT_INSPECTION_UNAVAILABLE",
        message: "Project inspection is unavailable.",
      });
    }
    const target = readProjectQueryTarget(request);
    if (target === undefined) {
      throw new ApiException({
        status: 400,
        code: "INVALID_REQUEST",
        message: "Either projectKey or selectionToken is required.",
      });
    }
    try {
      const description = await service.describeProject(target);
      // dir: 项目不属于 Git：返回空列表，由界面展示「普通目录」空状态。
      return description ?? {
        projectKey: target.projectKey ?? target.selectionToken,
        mainWorkspace: "",
        branches: {
          branches: [],
          remotes: [],
          remoteBranches: [],
          recommendedBranch: null,
          recommendationSource: null,
        },
        worktrees: [],
      };
    } catch (error) {
      if (error instanceof ProjectDirectoryUnavailableError) {
        throw new ApiException({
          status: 409,
          code: "PROJECT_UNAVAILABLE",
          message: error.message,
          retryable: true,
        });
      }
      if (error instanceof GitRepositoryError) {
        throw new ApiException({
          status: 503,
          code: "PROJECT_INSPECTION_UNAVAILABLE",
          message: error.message,
          retryable: error.reason === "unavailable",
        });
      }
      throw error;
    }
  }
}

function readProjectQueryTarget(
  request: IncomingMessage,
): ProjectQueryTarget | undefined {
  const url = new URL(request.url ?? "/", "http://localhost");
  const projectKey = url.searchParams.get("projectKey");
  const selectionToken = url.searchParams.get("selectionToken");
  if (projectKey && selectionToken === null) return { projectKey, selectionToken };
  if (selectionToken && projectKey === null) return { projectKey, selectionToken };
  return undefined;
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
