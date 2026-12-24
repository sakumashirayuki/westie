type CleanupKey = "drain" | "listener" | "adapter" | "services" | "database" | "mcp";
type Release = () => void | Promise<void>;

/** Nest 钩子与宿主都可以请求释放资源，首次调用的结果由两者共享。 */
export class ServerResourceCleanup {
  private readonly releases = new Map<CleanupKey, Release>();
  private readonly pending = new Map<CleanupKey, Promise<void>>();
  private readonly failures: { key: CleanupKey; error: unknown }[] = [];
  private closing = false;

  get isClosing() { return this.closing; }
  get errors(): readonly { key: CleanupKey; error: unknown }[] { return this.failures; }

  beginClosing(): void {
    this.closing = true;
  }

  assertAcquiring(): void {
    if (this.closing) throw new Error("Agent service is shutting down.");
  }

  register(key: CleanupKey, release: Release): void {
    this.assertAcquiring();
    if (this.releases.has(key)) throw new Error(`Duplicate cleanup registration: ${key}`);
    this.releases.set(key, release);
  }

  run(key: CleanupKey): Promise<void> {
    const previous = this.pending.get(key);
    if (previous) return previous;
    const release = this.releases.get(key);
    if (!release) return Promise.resolve();

    const task = this.release(key, release);
    this.pending.set(key, task);
    return task;
  }

  private async release(key: CleanupKey, action: Release): Promise<void> {
    try {
      await action();
    } catch (error) {
      if (!this.failures.some(failure => failure.error === error)) {
        this.failures.push({ key, error });
      }
      throw error;
    }
  }

  async runAll(...keys: CleanupKey[]): Promise<void> {
    // run 已记录错误，继续释放下一个资源，由宿主统一报告。
    for (const key of keys) await this.run(key).catch(() => {});
  }
}
