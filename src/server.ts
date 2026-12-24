import "reflect-metadata";
import { createServer, type Server } from "node:http";
import type { INestApplication } from "@nestjs/common";
import type { NodeAdapter, NodeRouter } from "@nestjs/platform-node";

import { HttpErrorFilter } from "./http/shared/http-error.filter.js";
import { writeHttpError, writeInternalError } from "./http/shared/http-response.js";
import { applyCors, corsAndPreflight } from "./http/shared/origin-policy.js";
import { RUN_CANCELLED_SHUTDOWN } from "./application/run-registry.js";

export { formatSseEvent, writeWithBackpressure } from "./http/shared/sse.js";

/** Nest 负责路由，实际 listener 由宿主管理，避免关闭时等待长连接。 */
export function configureAgentHttp(
  app: INestApplication,
  adapter: NodeAdapter,
  options: { allowedOrigin?: string; staticDirectory?: string },
  isClosing: () => boolean,
): Server {
  app.use(corsAndPreflight(options.allowedOrigin));
  app.useGlobalFilters(new HttpErrorFilter(options.staticDirectory));
  const router = adapter.getInstance<NodeRouter>();
  return createServer((request, response) => {
    try {
      if (isClosing()) {
        applyCors(request, response, options.allowedOrigin);
        writeHttpError(response, {
          status: 503, code: "SERVER_SHUTTING_DOWN", message: RUN_CANCELLED_SHUTDOWN,
        });
        return;
      }
      router(request, response);
    } catch {
      writeInternalError(response);
    }
  });
}
