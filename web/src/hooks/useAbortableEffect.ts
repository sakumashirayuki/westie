import { useEffect, type DependencyList } from "react";

/** 每次执行 Effect 时创建一个信号，依赖变化或组件卸载时取消这一轮的所有请求。 */
export function useAbortableEffect(
  effect: (signal: AbortSignal) => void | (() => void),
  deps: DependencyList,
): void {
  useEffect(() => {
    const controller = new AbortController();
    const cleanup = effect(controller.signal);
    return () => {
      controller.abort();
      cleanup?.();
    };
  }, deps);
}
