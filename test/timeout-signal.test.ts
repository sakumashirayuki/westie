import assert from "node:assert/strict";
import test from "node:test";

import { createTimeoutSignal } from "../src/timeout-signal.js";

test("a later cancellation preserves the original timeout reason", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const parent = new AbortController();
  const reason = new Error("timed out");
  using timeout = createTimeoutSignal(parent.signal, 50, reason);
  t.mock.timers.tick(50);
  parent.abort();
  assert.equal(timeout.signal.reason, reason);
});

test("an already cancelled caller takes precedence over the timeout", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const parent = AbortSignal.abort(new Error("cancelled"));
  using timeout = createTimeoutSignal(parent, 50, new Error("timed out"));
  assert.equal(timeout.signal.reason, parent.reason);
  t.mock.timers.tick(50);
  assert.equal(timeout.signal.reason, parent.reason);
});

test("leaving the request scope clears the timeout", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let signal: AbortSignal;
  {
    using timeout = createTimeoutSignal(undefined, 50, new Error("timed out"));
    signal = timeout.signal;
  }
  t.mock.timers.tick(50);
  assert.equal(signal.aborted, false);
});
