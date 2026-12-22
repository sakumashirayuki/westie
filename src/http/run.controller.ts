import type { IncomingMessage, ServerResponse } from "node:http";

import { All, Controller, Get, Head, HttpCode, Inject, Post, Req, Res } from "@nestjs/common";

import { ConversationRunCancelRoute } from "./conversation-run-cancel-route.js";
import { ConversationRunEventsRoute } from "./conversation-run-events-route.js";
import { ConversationRunSseRoute } from "./conversation-run-sse-route.js";
import { ConversationRunSteerRoute } from "./conversation-run-steer-route.js";
import { ConversationSubAgentCancelRoute } from "./conversation-sub-agent-cancel-route.js";
import { MethodNotAllowed } from "./http-response.js";
import { RawParam } from "./raw-param.js";
import { RunActivityRoute } from "./run-activity-route.js";
import { TrustedOrigin } from "./trusted-origin.guard.js";

const watchPath = "runs\\:watch";
const eventsPath = "conversations/:id/runs/:runId/events";
const cancelPath = "conversations/:id/runs/:runId\\:cancel";
const cancelChildPath = "conversations/:id/runs/:parentRunId/sub-agents/:childRunId\\:cancel";

@Controller("v1/agent")
export class RunController {
  constructor(
    @Inject(ConversationRunSseRoute) private readonly sse: ConversationRunSseRoute,
    @Inject(ConversationRunEventsRoute) private readonly events: ConversationRunEventsRoute,
    @Inject(ConversationRunSteerRoute) private readonly steer: ConversationRunSteerRoute,
    @Inject(ConversationRunCancelRoute) private readonly cancel: ConversationRunCancelRoute,
    @Inject(ConversationSubAgentCancelRoute) private readonly subAgentCancel: ConversationSubAgentCancelRoute,
    @Inject(RunActivityRoute) private readonly activity: RunActivityRoute,
  ) {}

  @Head([watchPath, eventsPath])
  rejectHead() {
    throw new MethodNotAllowed("GET, OPTIONS");
  }

  @Get(watchPath)
  watch(@Req() request: IncomingMessage, @Res() response: ServerResponse) {
    return this.activity.handle(request, response);
  }

  @Get(eventsPath)
  subscribe(
    @Req() request: IncomingMessage,
    @Res() response: ServerResponse,
    @RawParam("id") id: string,
    @RawParam("runId") runId: string,
  ) {
    return this.events.handle(request, response, id, runId);
  }

  @All([watchPath, eventsPath])
  rejectWrite() {
    throw new MethodNotAllowed("GET, OPTIONS");
  }

  @Post(cancelChildPath)
  @TrustedOrigin("This origin cannot stop a sub agent.")
  async cancelChild(
    @Req() request: IncomingMessage,
    @Res({ passthrough: true }) response: ServerResponse,
    @RawParam("id") id: string,
    @RawParam("parentRunId") parentRunId: string,
    @RawParam("childRunId") childRunId: string,
  ) {
    const result = await this.subAgentCancel.handle(request, id, parentRunId, childRunId);
    response.statusCode = result.status === "stopping" ? 202 : 200;
    return result;
  }

  @Post(cancelPath)
  @HttpCode(202)
  @TrustedOrigin("This origin cannot cancel a run.")
  cancelRun(
    @Req() request: IncomingMessage,
    @RawParam("id") id: string,
    @RawParam("runId") runId: string,
  ) {
    return this.cancel.handle(request, id, runId);
  }

  @All([cancelChildPath, cancelPath])
  rejectCancelMethod() {
    throw new MethodNotAllowed("POST, OPTIONS");
  }

  @All("conversations/:id/runs\\:steer")
  @HttpCode(202)
  steerRun(@Req() request: IncomingMessage, @RawParam("id") id: string) {
    return this.steer.handle(request, id);
  }

  @All("conversations/:id/runs\\:stream")
  stream(@Req() request: IncomingMessage, @Res() response: ServerResponse, @RawParam("id") id: string) {
    return this.sse.handle(request, response, id);
  }
}
