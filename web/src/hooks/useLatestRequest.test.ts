// @vitest-environment jsdom
import { renderHook } from "@testing-library/react";
import { expect, it, vi } from "vitest";

import { useLatestRequest } from "./useLatestRequest";

it("ignores late success and failure even when a request ignores cancellation", async () => {
  const { result } = renderHook(useLatestRequest);
  const callbacks = { onSuccess: vi.fn(), onError: vi.fn() };
  const first = vi.fn(async (_signal: AbortSignal) => "old");
  const second = vi.fn(async (_signal: AbortSignal) => { throw new Error("old"); });

  await Promise.all([
    result.current.run(first, callbacks),
    result.current.run(second, callbacks),
    result.current.run(async () => "current", callbacks),
  ]);

  expect(first.mock.calls[0]![0].aborted).toBe(true);
  expect(second.mock.calls[0]![0].aborted).toBe(true);
  expect(callbacks.onSuccess).toHaveBeenCalledExactlyOnceWith("current");
  expect(callbacks.onError).not.toHaveBeenCalled();
});

it("aborts a pending request on unmount and suppresses its error", async () => {
  const { result, unmount } = renderHook(useLatestRequest);
  const callbacks = { onSuccess: vi.fn(), onError: vi.fn() };
  const request = vi.fn(async (_signal: AbortSignal) => { throw new Error("failed"); });
  const pending = result.current.run(request, callbacks);
  unmount();
  await pending;

  expect(request.mock.calls[0]![0].aborted).toBe(true);
  expect(callbacks.onError).not.toHaveBeenCalled();
});
