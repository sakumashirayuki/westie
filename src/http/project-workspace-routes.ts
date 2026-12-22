import type { IncomingMessage } from "node:http";

import { Inject, Injectable } from "@nestjs/common";

import { ConversationOpenService } from "../application/conversation-open-service.js";
import { GitRepositoryError } from "../application/git-project-service.js";
import { ProjectDirectoryUnavailableError } from "../application/project-inspection.js";

import { ApiException } from "./http-response.js";

/**
 * 已登记项目或本次选择项目的只读 Git 信息：worktree 列表与本地分支。
 * 读取与创建共用同一份服务端授权：已登记项目用 `projectKey`，
 * 首次由目录选择器确认的项目用 `selectionToken`。
 */
@Injectable()
export class ProjectWorkspaceRoutes {
  constructor(
    @Inject(ConversationOpenService) private readonly conversationOpenService: ConversationOpenService | undefined,
  ) {}

  /** `GET /v1/agent/projects/worktrees?projectKey=<opaque>` 或 `?selectionToken=<token>` */
  async listWorktrees(request: IncomingMessage) {
    const { projectKey, mainWorkspace, worktrees } = await this.#describe(request);
    return { projectKey, mainWorkspace, worktrees };
  }

  /** `GET /v1/agent/projects/branches?projectKey=<opaque>` 或 `?selectionToken=<token>` */
  async listBranches(request: IncomingMessage) {
    const description = await this.#describe(request);
    return description.branches;
  }

  async #describe(request: IncomingMessage) {
    const service = this.conversationOpenService;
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
        projectKey: target.projectKey ?? target.selectionToken ?? "",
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
): { readonly projectKey: string | null; readonly selectionToken: string | null } | undefined {
  const url = new URL(request.url ?? "/", "http://localhost");
  const projectKey = url.searchParams.get("projectKey");
  const selectionToken = url.searchParams.get("selectionToken");
  if ((projectKey === null) === (selectionToken === null)) return undefined;
  if (projectKey === "") return undefined;
  if (selectionToken === "") return undefined;
  return { projectKey, selectionToken };
}
