import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";

const gptExtension = readFileSync(
  new URL("../extensions/gpt-responses-compat.ts", import.meta.url),
  "utf8"
);
const k2ThinkExtension = readFileSync(
  new URL("../extensions/k2think-compat.ts", import.meta.url),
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

test("K2Think extension normalizes only its exact Provider and model", () => {
  assert.match(k2ThinkExtension, /ctx\.model\?\.provider !== "ifm"/u);
  assert.match(k2ThinkExtension, /MBZUAI-IFM\/K2-Think-v2/u);
  assert.match(k2ThinkExtension, /part\.type === "text"/u);
  assert.match(k2ThinkExtension, /messages\.map/u);
  assert.doesNotMatch(k2ThinkExtension, /globalThis\.fetch|rejectUnauthorized|process\.env/u);
});
