import { useCallback, useEffect, useRef } from "react";

interface LatestRequestCallbacks<T> {
  onSuccess: (value: T) => void;
  onError: (error: unknown) => void;
}

/** 管理同一类请求的生命周期，只让最后一次请求更新界面。 */
export function useLatestRequest() {
  const controllerRef = useRef<AbortController | null>(null);

  const cancel = useCallback(() => {
    controllerRef.current?.abort();
    controllerRef.current = null;
  }, []);

  useEffect(() => cancel, [cancel]);

  const run = useCallback(async <T>(
    request: (signal: AbortSignal) => Promise<T>,
    callbacks: LatestRequestCallbacks<T>,
  ): Promise<void> => {
    cancel();
    const controller = new AbortController();
    controllerRef.current = controller;

    let value: T;
    try {
      value = await request(controller.signal);
    } catch (error) {
      if (controllerRef.current !== controller) return;
      controllerRef.current = null;
      callbacks.onError(error);
      return;
    }
    if (controllerRef.current !== controller) return;
    controllerRef.current = null;
    callbacks.onSuccess(value);
  }, [cancel]);

  return { run, cancel };
}
