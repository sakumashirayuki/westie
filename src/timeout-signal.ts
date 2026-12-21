/** 以外部取消和超时中先发生的原因为准。用 using 在请求结束时清理定时器。 */
export function createTimeoutSignal(
  parent: AbortSignal | undefined,
  timeoutMs: number,
  reason: Error,
) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(reason), timeoutMs);
  const signal = parent === undefined
    ? controller.signal
    : AbortSignal.any([parent, controller.signal]);

  return {
    signal,
    [Symbol.dispose]() {
      clearTimeout(timer);
    },
  };
}
