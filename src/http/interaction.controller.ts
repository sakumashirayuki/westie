import type { IncomingMessage, ServerResponse } from "node:http";

import { All, Controller, Inject, Post, Req, Res } from "@nestjs/common";

import { writeMethodNotAllowed } from "./http-response.js";
import { InteractionRoutes } from "./interaction-routes.js";
import { RawParam } from "./raw-param.js";
import { TrustedOrigin } from "./trusted-origin.guard.js";

@Controller("v1/agent/interactions")
export class InteractionController {
  constructor(@Inject(InteractionRoutes) private readonly routes: InteractionRoutes) {}

  @Post(":interactionId\\:respond")
  @TrustedOrigin("This origin cannot answer an interaction.")
  respond(
    @Req() request: IncomingMessage,
    @Res() response: ServerResponse,
    @RawParam("interactionId") interactionId: string,
  ) {
    return this.routes.respondToInteraction(request, response, interactionId);
  }

  @Post(":interactionId\\:select-file")
  @TrustedOrigin("This origin cannot select a file.")
  selectFile(
    @Req() request: IncomingMessage,
    @Res() response: ServerResponse,
    @RawParam("interactionId") interactionId: string,
  ) {
    return this.routes.selectFileForInteraction(request, response, interactionId);
  }

  @All([":interactionId\\:respond", ":interactionId\\:select-file"])
  rejectMethod(@Res() response: ServerResponse) {
    writeMethodNotAllowed(response, "POST, OPTIONS");
  }
}
