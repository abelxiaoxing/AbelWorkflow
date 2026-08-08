import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";

const gptExtension = readFileSync(
  new URL("../extensions/gpt-responses-compat.ts", import.meta.url),
  "utf8"
);
async function loadGptHandlers() {
  const handlers = new Map();
  const { default: register } = await import("../extensions/gpt-responses-compat.ts");
  register({
    on(event, handler) {
      handlers.set(event, handler);
    }
  });
  return handlers;
}

test("repository ships the current file-based Pi Extensions layout", () => {
  assert.equal(existsSync(new URL("../extensions/pi-gpt-responses-compat", import.meta.url)), false);
  assert.match(gptExtension, /normalizeInput\(payload\.input\)/u);
  assert.match(gptExtension, /store: false/u);
  assert.match(gptExtension, /gpt-5\.3-codex-spark/u);
  assert.match(gptExtension, /errorMessage: `503 \$\{errorMessage\}`/u);
  assert.doesNotMatch(gptExtension, /globalThis\.fetch|rejectUnauthorized|process\.env/u);
});

test("Responses compatibility targets only supported Responses Providers", async () => {
  const handler = (await loadGptHandlers()).get("before_provider_request");
  const payload = {
    input: [{ role: "user", content: "hello" }],
    max_output_tokens: 100
  };
  const context = (provider, api) => ({
    model: { provider, api, id: "model" },
    getSystemPrompt: () => "system"
  });

  for (const provider of ["gpt", "abelworkflow"]) {
    assert.deepEqual(handler({ payload }, context(provider, "openai-responses")), {
      input: [{
        role: "user",
        content: [{ type: "input_text", text: "hello" }]
      }],
      instructions: "system",
      store: false
    });
    assert.equal(handler({ payload }, context(provider, "openai-completions")), undefined);
  }
  assert.equal(handler({ payload }, context("other", "openai-responses")), undefined);
});

test("Responses compatibility preserves typed user message items", async () => {
  const handler = (await loadGptHandlers()).get("before_provider_request");
  const payload = {
    input: [{
      type: "message",
      role: "user",
      content: [{ type: "input_text", text: "summarize this" }]
    }]
  };
  const context = {
    model: { provider: "gpt", api: "openai-responses", id: "model" },
    getSystemPrompt: () => "system"
  };

  assert.deepEqual(handler({ payload }, context), {
    input: [{
      role: "user",
      content: [{ type: "input_text", text: "summarize this" }]
    }],
    instructions: "system",
    store: false
  });
});

test("Responses compatibility strips output limits from compaction requests", async () => {
  const handler = (await loadGptHandlers()).get("session_before_compact");
  const model = {
    provider: "gpt",
    api: "openai-responses",
    id: "gpt-test",
    baseUrl: "https://configured.example/v1",
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 100_000,
    maxTokens: 32_000
  };
  const usage = {
    input: 10,
    output: 5,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 15,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
  };
  let completionModel;
  let completionContext;
  let completionOptions;
  const context = {
    model,
    thinkingLevel: "xhigh",
    getSystemPrompt: () => "agent system prompt",
    modelRegistry: {
      async complete(requestModel, requestContext, options) {
        completionModel = requestModel;
        completionContext = requestContext;
        completionOptions = options;
        return {
          role: "assistant",
          content: [{ type: "text", text: "## Goal\nKeep working" }],
          api: model.api,
          provider: model.provider,
          model: model.id,
          usage,
          stopReason: "stop",
          timestamp: Date.now()
        };
      }
    }
  };
  const event = {
    preparation: {
      firstKeptEntryId: "kept-entry",
      messagesToSummarize: [{
        role: "user",
        content: [{ type: "text", text: "hello" }],
        timestamp: Date.now()
      }],
      turnPrefixMessages: [],
      isSplitTurn: false,
      tokensBefore: 42,
      fileOps: {
        read: new Set(["read.ts"]),
        written: new Set(),
        edited: new Set(["edit.ts"])
      },
      settings: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 }
    },
    branchEntries: [],
    customInstructions: undefined,
    reason: "manual",
    willRetry: false,
    signal: new AbortController().signal
  };

  const result = await handler(event, context);

  assert.equal(completionModel, model);
  assert.equal("maxTokens" in completionOptions, false);
  assert.equal(completionOptions.cacheRetention, "none");
  assert.equal(completionOptions.reasoningEffort, "xhigh");
  assert.match(completionContext.messages[0].content[0].text, /\[User\]: hello/u);
  const normalizedPayload = await completionOptions.onPayload({
    model: model.id,
    input: [
      { role: "system", content: completionContext.systemPrompt },
      { role: "user", content: [{ type: "input_text", text: "summary input" }] }
    ],
    max_output_tokens: 13_107,
    prompt_cache_key: "one-off"
  }, completionModel);
  assert.equal("max_output_tokens" in normalizedPayload, false);
  assert.equal("prompt_cache_key" in normalizedPayload, false);
  assert.equal(normalizedPayload.instructions, completionContext.systemPrompt);
  assert.deepEqual(result, {
    compaction: {
      summary: "## Goal\nKeep working\n\n<read-files>\nread.ts\n</read-files>\n\n<modified-files>\nedit.ts\n</modified-files>",
      firstKeptEntryId: "kept-entry",
      tokensBefore: 42,
      usage,
      details: { readFiles: ["read.ts"], modifiedFiles: ["edit.ts"] }
    }
  });
});

test("Responses compatibility preserves every explicit upstream error status", async () => {
  const handler = (await loadGptHandlers()).get("message_end");
  const context = {
    model: { provider: "abelworkflow", api: "openai-responses", id: "model" }
  };
  const message = {
    role: "assistant",
    stopReason: "error",
    errorMessage: "upstream_error: Upstream request failed"
  };

  assert.deepEqual(handler({ message }, context), {
    message: { ...message, errorMessage: `503 ${message.errorMessage}` }
  });
  for (const errorMessage of [
    "401 upstream_error: invalid_api_key",
    "upstream_error: HTTP 400 Bad Request",
    "upstream_error: status_code=403 forbidden",
    "OpenAI API error (422): upstream_error: invalid_request",
    'upstream_error: {"status":429,"message":"limited"}',
    "524 upstream_error: Upstream request failed"
  ]) {
    assert.equal(handler({ message: { ...message, errorMessage } }, context), undefined);
  }
  assert.equal(handler({ message }, {
    model: { provider: "abelworkflow", api: "openai-completions", id: "model" }
  }), undefined);
  assert.equal(handler({ message }, {
    model: { provider: "other", api: "openai-responses", id: "model" }
  }), undefined);
});
