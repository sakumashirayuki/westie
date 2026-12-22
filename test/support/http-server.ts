import { createAgentHttp } from "../../src/server.js";
import type { HttpDependencies } from "../../src/http/http.module.js";

export async function createTestServer(options: HttpDependencies) {
  const { app, server } = await createAgentHttp(options);
  server.once("close", () => app.close());
  return server;
}
