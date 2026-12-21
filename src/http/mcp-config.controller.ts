import type { IncomingMessage, ServerResponse } from "node:http";

import { All, Controller, Get, Head, Inject, Post, Put, Req, Res } from "@nestjs/common";
import { z } from "zod";

import {
  userMcpConfigStore,
  type UserMcpConfigStore,
} from "../infrastructure/mcp-config-store.js";
import {
  expandVariables,
  type McpServerDraft,
  type WorkspaceMcpServerConfig,
} from "../infrastructure/workspace-mcp-config.js";
import type { McpProbeResult } from "../mcp/probe.js";

import {
  writeHttpError,
  writeJson,
  writeMethodNotAllowed,
  writeNotFound,
} from "./http-response.js";
import { FULL_ACCESS_AVAILABLE, MCP_CONFIG } from "./http.tokens.js";
import { parseJsonRequest } from "./request-json.js";
import { TrustedOrigin } from "./trusted-origin.guard.js";

const serverNamePattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

const serverConfigSchema = z.strictObject({
  type: z.enum(["stdio", "http"]),
  command: z.string().min(1).optional(),
  args: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
  cwd: z.string().min(1).optional(),
  url: z.string().min(1).optional(),
  headers: z.record(z.string(), z.string()).optional(),
  timeoutMs: z.number().int().positive().max(600_000).optional(),
});

const saveRequestSchema = z.strictObject({
  servers: z.record(z.string(), serverConfigSchema),
});

const probeRequestSchema = z.strictObject({
  name: z.string(),
  config: serverConfigSchema,
});

export interface McpConfigOptions {
  readonly homeDir: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly store?: UserMcpConfigStore;
  readonly probe?: (config: WorkspaceMcpServerConfig) => Promise<McpProbeResult>;
}

const configPath = "mcp-config";
const probePath = "mcp-config\\:probe";
const denyMessage = "This origin cannot manage MCP config.";

@Controller("v1/agent")
export class McpConfigController {
  constructor(
    @Inject(MCP_CONFIG) private readonly options: McpConfigOptions | undefined,
    @Inject(FULL_ACCESS_AVAILABLE) private readonly fullAccessAvailable: boolean,
  ) {}

  @Head(configPath)
  rejectHead(@Res() response: ServerResponse) {
    writeMethodNotAllowed(response, "GET, OPTIONS");
  }

  @Get(configPath)
  @TrustedOrigin(denyMessage)
  async getConfig(@Res() response: ServerResponse): Promise<void> {
    if (!this.options) return writeNotFound(response);
    const store = this.#store();
    const config = await store.read(this.options.homeDir);
    writeJson(response, 200, {
      servers: config.servers,
      diagnostics: config.diagnostics.map(({ code, server, path, message }) => ({
        code,
        ...(server === undefined ? {} : { server }),
        path,
        message,
      })),
    });
  }

  @Put(configPath)
  @TrustedOrigin(denyMessage)
  async saveConfig(
    @Req() request: IncomingMessage,
    @Res() response: ServerResponse,
  ): Promise<void> {
    if (!this.options) return writeNotFound(response);
    if (!this.fullAccessAvailable) {
      writeHttpError(response, {
        status: 403,
        code: "MCP_CONFIG_REQUIRES_LOOPBACK",
        message: "MCP config can be edited only on a loopback-bound server.",
      });
      return;
    }

    const parsed = await parseJsonRequest(request, saveRequestSchema, {
      code: "INVALID_MCP_CONFIG",
      message: "Request body does not match the MCP config schema.",
    });
    if (!parsed.ok) {
      writeHttpError(response, parsed.error);
      return;
    }

    const build = this.#buildDrafts(parsed.data.servers);
    if (!build.ok) {
      writeHttpError(response, {
        status: 422,
        code: "INVALID_MCP_CONFIG",
        message: build.message,
      });
      return;
    }

    const store = this.#store();
    await store.write(this.options.homeDir, build.servers);
    await this.getConfig(response);
  }

  @Post(probePath)
  @TrustedOrigin(denyMessage)
  async probeServer(
    @Req() request: IncomingMessage,
    @Res() response: ServerResponse,
  ): Promise<void> {
    if (!this.options) return writeNotFound(response);

    const parsed = await parseJsonRequest(request, probeRequestSchema, {
      code: "INVALID_MCP_SERVER",
      message: "Request body does not match the MCP server schema.",
    });
    if (!parsed.ok) {
      writeHttpError(response, parsed.error);
      return;
    }

    const draft = this.#buildDraft(parsed.data.name, parsed.data.config);
    if (!draft.ok) {
      writeHttpError(response, {
        status: 422,
        code: "INVALID_MCP_SERVER",
        message: draft.message,
      });
      return;
    }

    const probe = this.options.probe ?? (() =>
      Promise.resolve({
        ok: false as const,
        message: "MCP probing is unavailable.",
      }));
    // 探测用展开后的值；落盘的 server.config 保留 ${VAR} 原串。
    writeJson(response, 200, await probe(draft.probeConfig));
  }

  @All(configPath)
  rejectConfigMethod(@Res() response: ServerResponse) {
    writeMethodNotAllowed(response, "GET, OPTIONS");
  }

  @All(probePath)
  rejectProbeMethod(@Res() response: ServerResponse) {
    writeMethodNotAllowed(response, "POST, OPTIONS");
  }

  #store(): UserMcpConfigStore {
    return this.options?.store ?? userMcpConfigStore;
  }

  #buildDrafts(
    rawServers: Record<string, z.infer<typeof serverConfigSchema>>,
  ):
    | { readonly ok: true; readonly servers: McpServerDraft[] }
    | { readonly ok: false; readonly message: string } {
    const errors: string[] = [];
    const servers: McpServerDraft[] = [];
    for (const [name, raw] of Object.entries(rawServers)) {
      const built = this.#buildDraft(name, raw);
      if (built.ok) servers.push(built.server);
      else errors.push(`${name}: ${built.message}`);
    }
    if (errors.length > 0) {
      return { ok: false, message: errors.join("; ") };
    }
    return { ok: true, servers };
  }

  #buildDraft(
    name: string,
    raw: z.infer<typeof serverConfigSchema>,
  ):
    | {
        readonly ok: true;
        /** 落盘形态，`${VAR}` 原串。 */
        readonly server: McpServerDraft;
        /** 探测形态，`${VAR}` 已展开。 */
        readonly probeConfig: WorkspaceMcpServerConfig;
      }
    | { readonly ok: false; readonly message: string } {
    if (!serverNamePattern.test(name) || name.length > 32) {
      return {
        ok: false,
        message:
          "server name must be 1-32 lowercase letters, digits, or single hyphens",
      };
    }
    const env = this.options?.env ?? process.env;

    let expandedEnv: Record<string, string> | undefined;
    if (raw.env !== undefined) {
      const result = expandVariables(raw.env, env);
      if (result === undefined) {
        return { ok: false, message: "env references an undefined variable" };
      }
      expandedEnv = result;
    }
    let expandedHeaders: Record<string, string> | undefined;
    if (raw.headers !== undefined) {
      const result = expandVariables(raw.headers, env);
      if (result === undefined) {
        return { ok: false, message: "headers reference an undefined variable" };
      }
      expandedHeaders = result;
    }

    if (raw.type === "stdio") {
      if (raw.command === undefined || raw.command === "") {
        return { ok: false, message: "stdio server requires a command" };
      }
      const base = {
        type: "stdio" as const,
        command: raw.command,
        ...(raw.args === undefined ? {} : { args: raw.args }),
        ...(raw.cwd === undefined ? {} : { cwd: raw.cwd }),
        timeoutMs: raw.timeoutMs ?? 60_000,
      };
      return {
        ok: true,
        server: {
          name,
          config: { ...base, ...(raw.env === undefined ? {} : { env: raw.env }) },
        },
        probeConfig: {
          ...base,
          ...(expandedEnv === undefined ? {} : { env: expandedEnv }),
        },
      };
    }

    if (raw.url === undefined || raw.url === "") {
      return { ok: false, message: "http server requires a url" };
    }
    const base = {
      type: "http" as const,
      url: raw.url,
      timeoutMs: raw.timeoutMs ?? 60_000,
    };
    return {
      ok: true,
      server: {
        name,
        config: {
          ...base,
          ...(raw.headers === undefined ? {} : { headers: raw.headers }),
        },
      },
      probeConfig: {
        ...base,
        ...(expandedHeaders === undefined ? {} : { headers: expandedHeaders }),
      },
    };
  }
}
