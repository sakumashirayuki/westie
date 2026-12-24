import type { IncomingMessage, ServerResponse } from "node:http";

import { All, Controller, Get, Head, HttpCode, Param, Post, Req, Res } from "@nestjs/common";

import { z } from "zod";
import { RunControlService } from "../../application/run-control-service.js";
import { MAX_STEERING_MESSAGE_BYTES } from "../../protocol.js";
import { ConversationRunAccess } from "./conversation-run-access.js";
import { ApiException, MethodNotAllowed } from "../shared/http-response.js";
import { parseJsonRequest } from "../shared/request-json.js";
import { RunActivityHandler } from "./run-activity-handler.js";
import { RunEventsHandler } from "./run-events-handler.js";
import { RunStreamHandler } from "./run-stream-handler.js";
import { TrustedOrigin } from "../shared/trusted-origin.guard.js";

const steeringRequestSchema = z.strictObject({
  runId: z.string().min(1),
  input: z.string().trim().min(1),
});

const watchPath = "runs\\:watch";
const eventsPath = "conversations/:id/runs/:runId/events";
const cancelPath = "conversations/:id/runs/:runId\\:cancel";
const cancelChildPath = "conversations/:id/runs/:parentRunId/sub-agents/:childRunId\\:cancel";

@Controller("v1/agent")
export class RunController {
  constructor(
    private readonly access: ConversationRunAccess,
    private readonly control: RunControlService,
    private readonly sse: RunStreamHandler,
    private readonly events: RunEventsHandler,
    private readonly activity: RunActivityHandler,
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
    @Param("id") id: string,
    @Param("runId") runId: string,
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
    @Param("id") id: string,
    @Param("parentRunId") parentRunId: string,
    @Param("childRunId") childRunId: string,
  ) {
    const conversation = await this.access.getConversation(request, id);
    const result = this.control.cancelChild(conversation, parentRunId, childRunId);
    response.statusCode = result.status === "stopping" ? 202 : 200;
    return result;
  }

  @Post(cancelPath)
  @HttpCode(202)
  @TrustedOrigin("This origin cannot cancel a run.")
  async cancelRun(
    @Req() request: IncomingMessage,
    @Param("id") id: string,
    @Param("runId") runId: string,
  ) {
    const conversation = await this.access.getConversation(request, id);
    return this.control.cancel(conversation, runId);
  }

  @All([cancelChildPath, cancelPath])
  rejectCancelMethod() {
    throw new MethodNotAllowed("POST, OPTIONS");
  }

  @All("conversations/:id/runs\\:steer")
  @HttpCode(202)
  async steerRun(@Req() request: IncomingMessage, @Param("id") id: string) {
    this.control.assertSteeringAvailable();
    const parsed = await parseJsonRequest(request, steeringRequestSchema, {
      code: "INVALID_REQUEST",
      message: "Request body does not match the steering schema.",
    });
    if (!parsed.ok) {
      throw new ApiException(parsed.error);
    }
    if (
      Buffer.byteLength(parsed.data.input, "utf8") > MAX_STEERING_MESSAGE_BYTES
    ) {
      throw new ApiException({
        status: 422,
        code: "INVALID_REQUEST",
        message: `Steering message exceeds ${MAX_STEERING_MESSAGE_BYTES} bytes.`,
      });
    }

    const conversation = await this.access.getConversation(request, id);

    return this.control.steer(conversation, parsed.data);
  }

  @All("conversations/:id/runs\\:stream")
  stream(@Req() request: IncomingMessage, @Res() response: ServerResponse, @Param("id") id: string) {
    return this.sse.handle(request, response, id);
  }
}
