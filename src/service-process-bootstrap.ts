import { dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";

import { ServiceProcessManager } from "./application/service-process-manager.js";
import { SQLitePersistentServiceStore } from "./infrastructure/sqlite/persistent-service-store.js";
import {
  MacOsServiceSandboxLauncher,
  type ServiceLauncher,
} from "./sandbox/service-sandbox-launcher.js";

export async function initializeServiceProcessManager(
  database: DatabaseSync,
  databasePath: string,
  launcher?: ServiceLauncher,
): Promise<ServiceProcessManager | undefined> {
  let manager: ServiceProcessManager | undefined;
  try {
    const dataDirectory = dirname(databasePath);
    const serviceLauncher = launcher ??
      await MacOsServiceSandboxLauncher.create(dataDirectory);
    manager = new ServiceProcessManager({
      store: new SQLitePersistentServiceStore(database),
      launcher: serviceLauncher,
      artifactsRoot: join(dataDirectory, "services"),
    });
    const interruptedServices = await manager.reconcileInterrupted();
    if (interruptedServices > 0) {
      console.warn(JSON.stringify({
        event: "service_recovery",
        reason: "PROCESS_RESTARTED",
        services: interruptedServices,
      }));
    }
    return manager;
  } catch (error) {
    await manager?.shutdown().catch(cleanupError => {
      console.error("Failed to shut down the partially initialized service manager", cleanupError);
    });
    console.warn(JSON.stringify({
      event: "service_sandbox_unavailable",
      message: error instanceof Error ? error.message : String(error),
    }));
    return undefined;
  }
}
