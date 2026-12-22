import "reflect-metadata";
import { createServer, type RequestListener, type Server } from "node:http";

import { NestFactory } from "@nestjs/core";
import { NodeAdapter, type NodeRouter } from "@nestjs/platform-node";

import { HttpErrorFilter } from "./http/http-error.filter.js";
import { HttpModule, type HttpDependencies } from "./http/http.module.js";
import { writeInternalError } from "./http/http-response.js";
import { corsAndPreflight } from "./http/origin-policy.js";

export { formatSseEvent, writeWithBackpressure } from "./http/sse.js";

function createAgentServer(listener: RequestListener): Server {
  return createServer((request, response) => {
    try {
      listener(request, response);
    } catch {
      writeInternalError(response);
    }
  });
}

/** Nest 负责请求处理，监听和连接排空由宿主统一管理。 */
export async function createAgentHttp(dependencies: HttpDependencies) {
  const adapter = new NodeAdapter();
  const app = await NestFactory.create(HttpModule.register(dependencies), adapter, {
    bodyParser: false,
    abortOnError: false,
    logger: ["error"],
  });
  try {
    app.use(corsAndPreflight(dependencies.allowedOrigin));
    app.useGlobalFilters(new HttpErrorFilter(dependencies.staticDirectory));
    await app.init();
    const server = createAgentServer(adapter.getInstance<NodeRouter>());
    return { server, app };
  } catch (error) {
    await app.close().catch(() => {});
    throw error;
  }
}
