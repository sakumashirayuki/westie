import type { IncomingMessage, ServerResponse } from "node:http";

import { All, Controller, Get, HttpCode, Inject, NotFoundException, Param, Post, Req, Res } from "@nestjs/common";

import { ConversationOpenService } from "../application/conversation-open-service.js";

import { ApiException, MethodNotAllowed } from "./http-response.js";
import { ProjectWorkspaceRoutes } from "./project-workspace-routes.js";
import { readJsonBody } from "./request-json.js";
import { TrustedOrigin } from "./trusted-origin.guard.js";
import { WorkspaceProjectsRoutes } from "./workspace-projects-route.js";

const selectPath = "conversations\\:select-workspace";
const openPath = "conversations\\:open";
const projectReads = ["projects/worktrees", "projects/branches", "worktree-operations/:operationId"];

@Controller("v1/agent")
export class WorkspaceController {
  constructor(
    @Inject(WorkspaceProjectsRoutes) private readonly workspace: WorkspaceProjectsRoutes,
    @Inject(ProjectWorkspaceRoutes) private readonly projects: ProjectWorkspaceRoutes,
    @Inject(ConversationOpenService) private readonly openService: ConversationOpenService | undefined,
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
    return this.workspace.inspectSelectedDirectory(request, read.body, response);
  }

  @All(selectPath)
  rejectSelect() {
    throw new MethodNotAllowed("POST");
  }

  @Post(openPath)
  @TrustedOrigin("This origin cannot open a conversation.")
  open(
    @Req() request: IncomingMessage,
    @Res({ passthrough: true }) response: ServerResponse,
  ) {
    return this.workspace.openConversation(request, response);
  }

  @All(openPath)
  rejectOpen() {
    throw new MethodNotAllowed("POST, OPTIONS");
  }

  @Get("projects/worktrees")
  @TrustedOrigin("This origin cannot list project worktrees.")
  worktrees(@Req() request: IncomingMessage) {
    return this.projects.listWorktrees(request);
  }

  @Get("projects/branches")
  @TrustedOrigin("This origin cannot list project branches.")
  branches(@Req() request: IncomingMessage) {
    return this.projects.listBranches(request);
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
}
