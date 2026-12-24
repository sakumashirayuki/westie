import { stat } from "node:fs/promises";
import { Inject, Injectable } from "@nestjs/common";

import type { HostDirectoryPicker } from "../infrastructure/host-file-picker.js";
import { CONVERSATION_STORE, HOST_DIRECTORY_PICKER, PROJECT_SERVICES } from "../nest/tokens.js";
import { OpenConversationError, projectFailure } from "./conversation-open-service.js";
import type { ConversationStore } from "./conversation-store.js";
import type { GitBranchRecommendation } from "./git-project-service.js";
import type { ProjectServices } from "./project-services.js";

/** 项目分支与 worktree 查询的定位方式：选择令牌或已登记项目 key。 */
export type ProjectQueryTarget =
  | { readonly projectKey: string; readonly selectionToken: null }
  | { readonly projectKey: null; readonly selectionToken: string };

export interface ProjectDescription {
  readonly projectKey: string;
  readonly mainWorkspace: string;
  /** 本地分支、远端分支与推荐值；读取失败时调用方不返回本结构。 */
  readonly branches: GitBranchRecommendation;
  readonly worktrees: readonly {
    readonly path: string;
    readonly branch: string | null;
    readonly commit: string;
    readonly kind: "main" | "worktree";
    readonly available: boolean;
  }[];
}

export class DirectorySelectionError extends Error {
  constructor(readonly code: "HOST_DIRECTORY_PICKER_UNAVAILABLE" | "HOST_DIRECTORY_PICKER_CANCELLED") {
    super(code);
  }
}

@Injectable()
export class WorkspaceService {
  constructor(
    @Inject(CONVERSATION_STORE) private readonly store: ConversationStore,
    @Inject(PROJECT_SERVICES) private readonly projects: ProjectServices,
    @Inject(HOST_DIRECTORY_PICKER) private readonly picker?: HostDirectoryPicker,
  ) {}

  async selectWorkspace(signal?: AbortSignal) {
    if (!this.picker) throw new DirectorySelectionError("HOST_DIRECTORY_PICKER_UNAVAILABLE");
    const selection = await this.picker.pickDirectory(signal);
    if (selection.status === "cancelled") {
      throw new DirectorySelectionError("HOST_DIRECTORY_PICKER_CANCELLED");
    }
    const identity = await this.projects.projectInspection.inspectSelectedDirectory(selection.path, signal);
    signal?.throwIfAborted();
    const selectionToken = this.projects.selectionTokens.issue({
      selectedPath: identity.selectedPath,
      checkout: identity.checkout,
    });
    return { identity, selectionToken };
  }

  /**
   * 读取项目的分支与 worktree 列表。首次通过选择令牌进入的项目用令牌解析
   * （与创建请求同一份授权），已登记项目按持久化锚点解析。dir: 项目不属于
   * Git，返回 null 由调用方展示空状态。
   */
  async describeProject(
    target: ProjectQueryTarget,
    signal?: AbortSignal,
  ): Promise<ProjectDescription | null> {
    const project = await this.#resolveQueryProject(target, signal);
    if (project === null) return null;
    const identity = await this.projects.git.verifyProject(project.key, project.root, signal)
      .catch((error: unknown) => { throw projectFailure(error); });
    const branches = await this.projects.git.listBranches(
      identity.mainWorkspace,
      signal,
    );
    const worktrees = await Promise.all(
      identity.worktrees.map(async (entry) => ({
        path: entry.path,
        branch: entry.branch,
        commit: entry.commit,
        kind: entry.path === identity.mainWorkspace
          ? ("main" as const)
          : ("worktree" as const),
        available: await isDirectory(entry.path),
      })),
    );
    return {
      projectKey: identity.key,
      mainWorkspace: identity.mainWorkspace,
      branches,
      worktrees,
    };
  }

  /** 令牌是本次选择的授权，可以代表一个尚未登记过的项目；key 只能查已登记的。 */
  async #resolveQueryProject(
    target: ProjectQueryTarget,
    signal: AbortSignal | undefined,
  ): Promise<{ readonly key: string; readonly root: string } | null> {
    if (target.selectionToken !== null) {
      const selection = this.projects.selectionTokens.get(target.selectionToken);
      if (selection === undefined) {
        throw new OpenConversationError(
          "PROJECT_SELECTION_INVALID",
          "目录选择已过期，请重新选择目录。",
          409,
        );
      }
      const identity = await this.projects.projectInspection
        .inspectSelectedDirectory(selection.selectedPath, signal)
        .catch((error: unknown) => {
          throw projectFailure(error);
        });
      // 签令牌时是 Git 项目、现在只读到普通目录：Git 暂时没读到，按「无 Git
      // 信息」处理，不把项目改判成 dir:。
      if (selection.checkout !== null && identity.checkout === null) return null;
      if (identity.assignment === null) {
        throw new OpenConversationError(
          "PROJECT_UNAVAILABLE",
          identity.failureReason ?? "Git 信息暂时不可用。",
          409,
          true,
        );
      }
      if (identity.assignment.projectKey.startsWith("dir:")) return null;
      return {
        key: identity.assignment.projectKey,
        root: identity.assignment.projectRoot,
      };
    }
    if (target.projectKey.startsWith("dir:")) {
      return null;
    }
    const project = this.store.findConversationProject(target.projectKey);
    if (project === undefined) {
      throw new OpenConversationError("PROJECT_NOT_FOUND", "项目未登记。", 404);
    }
    return { key: project.projectKey, root: project.projectRoot };
  }
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}
