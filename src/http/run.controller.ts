import type { IncomingMessage, ServerResponse } from "node:http";

import { All, Controller, Get, Head, Inject, Post, Req, Res } from "@nestjs/common";

import { ConversationRunCancelRoute } from "./conversation-run-cancel-route.js";
import { ConversationRunEventsRoute } from "./conversation-run-events-route.js";
import { ConversationRunSseRoute } from "./conversation-run-sse-route.js";
import { ConversationRunSteerRoute } from "./conversation-run-steer-route.js";
import { ConversationSubAgentCancelRoute } from "./conversation-sub-agent-cancel-route.js";
import { writeMethodNotAllowed } from "./http-response.js";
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
  rejectHead(@Res() response: ServerResponse) {
    writeMethodNotAllowed(response, "GET, OPTIONS");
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
  rejectWrite(@Res() response: ServerResponse) {
    writeMethodNotAllowed(response, "GET, OPTIONS");
  }

  @Post(cancelChildPath)
  @TrustedOrigin("This origin cannot stop a sub agent.")
  cancelChild(
    @Req() request: IncomingMessage,
    @Res() response: ServerResponse,
    @RawParam("id") id: string,
    @RawParam("parentRunId") parentRunId: string,
    @RawParam("childRunId") childRunId: string,
  ) {
    return this.subAgentCancel.handle(request, response, id, parentRunId, childRunId);
  }

  @Post(cancelPath)
  @TrustedOrigin("This origin cannot cancel a run.")
  cancelRun(
    @Req() request: IncomingMessage,
    @Res() response: ServerResponse,
    @RawParam("id") id: string,
    @RawParam("runId") runId: string,
  ) {
    return this.cancel.handle(request, response, id, runId);
  }

  @All([cancelChildPath, cancelPath])
  rejectCancelMethod(@Res() response: ServerResponse) {
    writeMethodNotAllowed(response, "POST, OPTIONS");
  }

  @All("conversations/:id/runs\\:steer")
  steerRun(@Req() request: IncomingMessage, @Res() response: ServerResponse, @RawParam("id") id: string) {
    return this.steer.handle(request, response, id);
  }

  @All("conversations/:id/runs\\:stream")
  stream(@Req() request: IncomingMessage, @Res() response: ServerResponse, @RawParam("id") id: string) {
    return this.sse.handle(request, response, id);
  }
}
