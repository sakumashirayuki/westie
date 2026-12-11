import assert from "node:assert/strict";
import test from "node:test";

import { DeepSeekProvider } from "../src/providers/deepseek.js";
import { OpenAICompatibleProvider } from "../src/providers/openai-compatible.js";
import { RetryingProvider } from "../src/providers/retrying-provider.js";
import { supportsImageInput } from "../src/providers/image-input.js";
import { OpenAIProvider } from "../src/providers/openai.js";

test("enables image input only for the first-version model combinations", () => {
  assert.equal(
    supportsImageInput(new OpenAIProvider({ apiKey: "k", model: "gpt-5.2" })),
    true,
  );
  assert.equal(
    supportsImageInput(new OpenAIProvider({
      apiKey: "k",
      model: "gpt-5.2-2025-12-11",
    })),
    true,
  );
  assert.equal(
    supportsImageInput(new OpenAIProvider({ apiKey: "k", model: "gpt-4o" })),
    false,
  );
  assert.equal(
    supportsImageInput(new DeepSeekProvider({
      apiKey: "k",
      model: "deepseek-flash",
    })),
    true,
  );
  assert.equal(
    supportsImageInput(new OpenAICompatibleProvider({
      apiKey: "k",
      baseURL: "http://127.0.0.1:8317/v1",
      model: "DeepSeek-V4.1-Flash",
    })),
    true,
  );
  assert.equal(
    supportsImageInput(new DeepSeekProvider({
      apiKey: "k",
      model: "deepseek-v4-pro",
    })),
    false,
  );
});

test("keeps image input detection through the retrying wrapper", () => {
  const wrapped = new RetryingProvider(new DeepSeekProvider({
    apiKey: "k",
    model: "deepseek-flash",
  }));
  assert.equal(supportsImageInput(wrapped), true);

  const wrappedOpenAI = new RetryingProvider(new OpenAIProvider({
    apiKey: "k",
    model: "gpt-5.2",
  }));
  assert.equal(supportsImageInput(wrappedOpenAI), true);
});
