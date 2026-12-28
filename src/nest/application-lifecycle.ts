import type { Server } from "node:http";
import {
  Inject, Injectable, type BeforeApplicationShutdown,
  type OnApplicationBootstrap, type OnApplicationShutdown,
} from "@nestjs/common";
import { RunRegistry, RUN_CANCELLED_SHUTDOWN } from "../application/run-registry.js";
import type { LarkBridge } from "../lark/lark-bridge.js";
import { ServerResourceCleanup } from "./server-resource-cleanup.js";
import { LARK_BRIDGE } from "./tokens.js";

@Injectable()
export class ApplicationLifecycle implements OnApplicationBootstrap, BeforeApplicationShutdown, OnApplicationShutdown {
  private listener?: Server;
  private stopped?: Promise<void>;

  constructor(
    @Inject(LARK_BRIDGE) private readonly bridge: LarkBridge,
    private readonly registry: RunRegistry,
    private readonly cleanup: ServerResourceCleanup,
  ) {
    cleanup.register("drain", () => bridge.shutdown(() => this.cancelRuns()));
  }

  attachListener(listener: Server): void {
    this.listener = listener;
    this.cleanup.register("listener", async () => {
      this.stopAccepting();
      listener.closeAllConnections();
      await this.stopped;
    });
  }

  onApplicationBootstrap(): Promise<void> {
    this.cleanup.assertAcquiring();
    return this.bridge.start();
  }

  // 立即停止接收新连接，等待 Run 结束后再断开 SSE。
  stopAccepting(): void {
    const server = this.listener;
    if (!server || this.stopped) return;
    const listening = server.listening;
    this.stopped = new Promise<void>((resolve, reject) => {
      server.close(error => {
        if (!error || (!listening && "code" in error && error.code === "ERR_SERVER_NOT_RUNNING")) resolve();
        else reject(error);
      });
    });
    // listener 步骤稍后读取相同 Promise 的结果。
    void this.stopped.catch(() => {});
  }

  beforeApplicationShutdown(): Promise<void> {
    this.cleanup.beginClosing();
    this.stopAccepting();
    return this.cleanup.runAll("drain", "listener");
  }

  onApplicationShutdown(): Promise<void> {
    return this.cleanup.runAll("services", "database", "mcp");
  }

  private async cancelRuns(): Promise<void> {
    let timeout: NodeJS.Timeout | undefined;
    const deadline = new Promise<void>(resolve => {
      timeout = setTimeout(resolve, 10_000);
      timeout.unref();
    });
    try {
      await Promise.race([this.registry.cancelAll(RUN_CANCELLED_SHUTDOWN), deadline]);
    } finally {
      clearTimeout(timeout);
    }
  }
}
