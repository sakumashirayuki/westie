import type { IncomingMessage, ServerResponse } from "node:http";

import { All, Controller, Get, Head, Inject, Param, Post, Req, Res } from "@nestjs/common";

import { ConversationOpenService } from "../application/conversation-open-service.js";

import { writeHttpError, writeJson, writeMethodNotAllowed, writeNotFound } from "./http-response.js";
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
  @TrustedOrigin("This origin cannot open a host directory picker.")
  async selectWorkspace(@Req() request: IncomingMessage, @Res() response: ServerResponse) {
    const read = await readJsonBody(request);
    if (!read.ok) return writeHttpError(response, read.error);
    await this.workspace.inspectSelectedDirectory(request, read.body, response);
  }

  @All(selectPath)
  rejectSelect(@Res() response: ServerResponse) {
    writeMethodNotAllowed(response, "POST");
  }

  @Post(openPath)
  @TrustedOrigin("This origin cannot open a conversation.")
  open(@Req() request: IncomingMessage, @Res() response: ServerResponse) {
    return this.workspace.openConversation(request, response);
  }

  @All(openPath)
  rejectOpen(@Res() response: ServerResponse) {
    writeMethodNotAllowed(response, "POST, OPTIONS");
  }

  @Head(projectReads)
  rejectHead(@Res() response: ServerResponse) {
    writeMethodNotAllowed(response, "GET, OPTIONS");
  }

  @Get("projects/worktrees")
  @TrustedOrigin("This origin cannot list project worktrees.")
  worktrees(@Req() request: IncomingMessage, @Res() response: ServerResponse) {
    return this.projects.listWorktrees(request, response);
  }

  @Get("projects/branches")
  @TrustedOrigin("This origin cannot list project branches.")
  branches(@Req() request: IncomingMessage, @Res() response: ServerResponse) {
    return this.projects.listBranches(request, response);
  }

  @Get("worktree-operations/:operationId")
  @TrustedOrigin("This origin cannot inspect a worktree operation.")
  async operation(@Param("operationId") id: string, @Res() response: ServerResponse) {
    const operation = await this.openService?.inspectOperation(id);
    if (operation === undefined) return writeNotFound(response);
    writeJson(response, 200, operation);
  }

  @All(projectReads)
  rejectWrite(@Res() response: ServerResponse) {
    writeMethodNotAllowed(response, "GET, OPTIONS");
  }
}
