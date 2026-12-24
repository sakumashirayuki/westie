import "reflect-metadata";
import type { AddressInfo } from "node:net";
import type { INestApplication } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { NodeAdapter } from "@nestjs/platform-node";

import type { HostDirectoryPicker } from "./infrastructure/host-file-picker.js";
import { LarkBridgeShutdownError } from "./lark/lark-bridge.js";
import { AppModule } from "./nest/app.module.js";
import { ApplicationLifecycle } from "./nest/application-lifecycle.js";
import { ServerResourceCleanup } from "./nest/server-resource-cleanup.js";
import type { SandboxRunnerFactory } from "./runtime.js";
import type { ServiceLauncher } from "./sandbox/service-sandbox-launcher.js";
import { configureAgentHttp } from "./server.js";
import { loadAgentServerConfig } from "./server-config.js";

export interface StartAgentServerOptions {
  /** 建会话时的目录来源；缺省弹 macOS 原生选择器。 */
  readonly hostDirectoryPicker?: HostDirectoryPicker;
  /** 监听端口；允许 0 表示由操作系统分配，缺省使用配置端口。 */
  readonly port?: number;
  /** 工具的沙箱实现；缺省 macOS Seatbelt，测试可替换。 */
  readonly sandboxRunnerFactory?: SandboxRunnerFactory;
  /** Git 可执行文件；缺省按 PATH 解析 `git`。 */
  readonly gitExecutable?: string;
  /** Westie 管理的 worktree 根目录；缺省 `~/.westie/worktrees`。 */
  readonly worktreeRoot?: string;
  /** 持久进程的沙箱 launcher；缺省 macOS Seatbelt，测试可替换。 */
  readonly serviceLauncher?: ServiceLauncher;
}

/** 已启动的服务句柄：宿主据此加载页面并在退出时等待业务清理。 */
export interface RunningAgentServer {
  readonly url: string;
  close(): Promise<void>;
}

/** 装配并启动 HTTP 服务；进程入口与其他宿主脚本共用这一份装配。 */
export async function startAgentServer(
  options: StartAgentServerOptions = {},
): Promise<RunningAgentServer> {
  const config = loadAgentServerConfig(process.env, process.cwd());
  const cleanup = new ServerResourceCleanup();
  const adapter = new NodeAdapter();
  const closeAdapter = adapter.close.bind(adapter);
  cleanup.register("adapter", async () => { await closeAdapter(); });
  adapter.close = () => cleanup.run("adapter");

  let app: INestApplication | undefined;
  let lifecycle: ApplicationLifecycle | undefined;
  let closing: Promise<void> | undefined;

  async function shutdown(): Promise<void> {
    cleanup.beginClosing();
    lifecycle?.stopAccepting();
    const errors = new Set<unknown>();
    function collect(error: unknown) {
      if (error instanceof LarkBridgeShutdownError) error.errors.forEach(cause => errors.add(cause));
      else errors.add(error);
    }
    try {
      await app?.close();
    } catch (error) {
      collect(error);
    } finally {
      // create 失败时可能尚无 app，prepareClose 或 dispose 失败也会跳过后续钩子。
      await cleanup.runAll("drain", "listener", "adapter", "services", "database", "mcp");
      for (const { error } of cleanup.errors) collect(error);
    }
    if (errors.size === 1) throw errors.values().next().value;
    if (errors.size > 1) throw new AggregateError(errors, "Agent server shutdown failed");
  }

  try {
    app = await NestFactory.create(AppModule.register(config, options, cleanup), adapter, {
      bodyParser: false,
      abortOnError: false,
      logger: ["error"],
    });
    lifecycle = app.get<ApplicationLifecycle>(ApplicationLifecycle);
    const server = configureAgentHttp(app, adapter, {
      allowedOrigin: config.allowedOrigin,
      staticDirectory: "web/dist",
    }, () => cleanup.isClosing);
    lifecycle.attachListener(server);
    await app.init();

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(options.port ?? config.port, config.host, () => {
        server.off("error", reject);
        resolve();
      });
    });
    const url = `http://${config.host}:${(server.address() as AddressInfo).port}`;
    console.log(`Agent SSE server listening on ${url}`);
    return { url, close: () => closing ??= shutdown() };
  } catch (error) {
    await shutdown().catch(cleanupError => {
      console.error("Failed to release server resources during startup", cleanupError);
    });
    throw error;
  }
}
