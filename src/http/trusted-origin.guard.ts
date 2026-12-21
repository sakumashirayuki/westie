import type { IncomingMessage } from "node:http";

import {
  applyDecorators, ForbiddenException, Inject, Injectable, SetMetadata, UseGuards,
  type CanActivate, type ExecutionContext,
} from "@nestjs/common";
import { Reflector } from "@nestjs/core";

import { ALLOWED_ORIGIN } from "./http.tokens.js";
import { isTrustedHostActionOrigin } from "./origin-policy.js";

const DENY_MESSAGE = Symbol("denyMessage");

@Injectable()
class TrustedOriginGuard implements CanActivate {
  constructor(
    @Inject(ALLOWED_ORIGIN) private readonly allowedOrigin: string | undefined,
    @Inject(Reflector) private readonly reflector: Reflector,
  ) {}

  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<IncomingMessage>();
    if (isTrustedHostActionOrigin(request, this.allowedOrigin)) return true;
    throw new ForbiddenException(this.reflector.get<string>(DENY_MESSAGE, context.getHandler()));
  }
}

export function TrustedOrigin(message: string): MethodDecorator {
  return applyDecorators(SetMetadata(DENY_MESSAGE, message), UseGuards(TrustedOriginGuard));
}
