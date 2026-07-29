import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  buildPiAuthConfig,
  buildPiModelsConfig,
  buildPiSettingsConfig,
  resolveExistingPiApiConfig
} from "../lib/providers/pi.mjs";

async function loadPiCompatibilityHandlers() {
  const handlers = new Map();
  const { default: register } = await import(
    "../extensions/pi-gpt-responses-compat/compat.mjs"
  );
  register({
    on(event, handler) {
      handlers.set(event, handler);
    }
  });
  return handlers;
}

test("Pi current-provider config builder preserves existing model overrides and settings defaults", () => {
  const existing = {
    providers: {
      other: { baseUrl: "https://other.example/v1" },
      relay: {
        baseUrl: "https://old.example/v1",
        api: "openai-responses",
        apiKey: "old-key",
        compat: { supportsUsageInStreaming: false },
        models: [
          {
            id: "relay-a",
            name: "GPT Custom",
            reasoning: false,
            input: ["text"],
            contextWindow: 1000,
            maxTokens: 2000,
            compat: { maxTokensField: "max_tokens" }
          }
        ]
      }
    }
  };

  const nextModels = buildPiModelsConfig(existing, {
    providerId: "relay",
    baseUrl: "https://new.example/v1",
    api: "openai-responses",
    modelIds: ["relay-a", "relay-new"]
  });

  assert.equal(nextModels.providers.other.baseUrl, "https://other.example/v1");
  assert.equal(nextModels.providers.relay.baseUrl, "https://new.example/v1");
  assert.equal(Object.hasOwn(nextModels.providers.relay, "apiKey"), false);
  assert.equal(nextModels.providers.relay.compat.supportsUsageInStreaming, false);
  assert.equal(nextModels.providers.relay.compat.supportsDeveloperRole, false);
  assert.deepEqual(nextModels.providers.relay.models[0], {
    id: "relay-a",
    name: "GPT Custom",
    reasoning: false,
    input: ["text"],
    contextWindow: 1000,
    maxTokens: 2000,
    compat: { maxTokensField: "max_tokens" }
  });
  assert.deepEqual(nextModels.providers.relay.models[1], {
    id: "relay-new",
    name: "relay-new",
    reasoning: true,
    input: ["text", "image"],
    contextWindow: 262144,
    maxTokens: 64000
  });

  assert.deepEqual(buildPiSettingsConfig({}, "relay", "relay-a"), {
    defaultProvider: "relay",
    defaultModel: "relay-a",
    defaultThinkingLevel: "high",
    enableSkillCommands: true
  });
});

test("Pi auth config preserves provider environment settings", () => {
  assert.deepEqual(buildPiAuthConfig({
    other: { type: "api_key", key: "other-key" },
    relay: {
      type: "api_key",
      key: "old-key",
      env: { HTTPS_PROXY: "http://127.0.0.1:7890" }
    }
  }, "relay", "new-key"), {
    other: { type: "api_key", key: "other-key" },
    relay: {
      type: "api_key",
      key: "new-key",
      env: {
        HTTPS_PROXY: "http://127.0.0.1:7890"
      }
    }
  });
});

test("Pi extension only applies Responses API payload compatibility", () => {
  const content = readFileSync(new URL("../extensions/pi-gpt-responses-compat/index.ts", import.meta.url), "utf8");
  assert.doesNotMatch(content, /globalThis\.fetch|dispatcher|rejectUnauthorized/u);
});

test("Pi Responses compatibility follows the model API instead of its Provider ID", () => {
  const content = readFileSync(new URL("../extensions/pi-gpt-responses-compat/compat.mjs", import.meta.url), "utf8");
  assert.match(content, /ctx\.model\?\.api !== "openai-responses"/u);
  assert.doesNotMatch(content, /ctx\.model\?\.provider !== "gpt"/u);
});

test("Pi Responses compatibility marks streamed upstream failures as retryable", async () => {
  const handler = (await loadPiCompatibilityHandlers()).get("message_end");
  assert.equal(typeof handler, "function");

  const message = {
    role: "assistant",
    api: "openai-responses",
    provider: "relay",
    stopReason: "error",
    errorMessage: "upstream_error: Upstream request failed"
  };
  const context = { model: { api: "openai-responses" } };

  assert.deepEqual(await handler({ message }, context), {
    message: {
      ...message,
      errorMessage: "503 upstream_error: Upstream request failed"
    }
  });
  assert.equal(message.errorMessage, "upstream_error: Upstream request failed");

  for (const errorMessage of [
    "503 upstream_error: Upstream request failed",
    "401 upstream_error: invalid_api_key",
    "upstream_error: 401 Unauthorized",
    "upstream_error: HTTP 401. Unauthorized",
    "upstream_error: HTTP/1.0 400 Bad Request",
    "upstream_error: HTTP/1.1 401 Unauthorized",
    "upstream_error: HTTP/2 403 Forbidden",
    "upstream_error: 400; invalid_request",
    "upstream_error: 403/forbidden",
    "OpenAI API error (400): upstream_error: invalid_request",
    "upstream_error: status_code=401 invalid_api_key",
    "upstream_error: error code: 400 invalid_request",
    'upstream_error: {"status":403,"message":"forbidden"}',
    'upstream_error: {"code":401}',
    'upstream_error: {"code":"401"}',
    'upstream_error: {"statusCode":401}',
    'upstream_error: {"statusCode":"401"}'
  ]) {
    assert.equal(await handler({ message: { ...message, errorMessage } }, context), undefined);
  }

  for (const status of [520, 521, 522]) {
    const errorMessage = `OpenAI API error (${status}): upstream_error: Upstream request failed`;
    assert.deepEqual(await handler({ message: { ...message, errorMessage } }, context), {
      message: {
        ...message,
        errorMessage: `503 ${errorMessage}`
      }
    });
  }
  assert.equal(await handler({ message }, { model: { api: "openai-completions" } }), undefined);
});

test("Pi Responses compatibility normalizes 524 for every supported Pi version", async () => {
  const handler = (await loadPiCompatibilityHandlers()).get("message_end");
  const message = {
    role: "assistant",
    stopReason: "error",
    errorMessage: "524 upstream_error: Upstream request failed"
  };

  assert.deepEqual(await handler({ message }, { model: { api: "openai-responses" } }), {
    message: {
      ...message,
      errorMessage: "503 524 upstream_error: Upstream request failed"
    }
  });
});

test("resolveExistingPiApiConfig reads the current default provider URL and API key", () => {
  const config = resolveExistingPiApiConfig({
    providers: {
      ignored: { baseUrl: "https://ignored.example/v1", apiKey: "ignored-key" },
      relay: {
        baseUrl: "https://example.com/v1",
        api: "openai-completions",
        apiKey: "stale-key",
        models: [{ id: "relay-a" }, { id: "relay-b" }]
      }
    }
  }, {
    defaultProvider: "relay",
    defaultModel: "relay-b"
  }, {
    ignored: { type: "api_key", key: "ignored-auth-key" },
    relay: { type: "api_key", key: "relay-auth-key" }
  });

  assert.deepEqual(config, {
    providerId: "relay",
    baseUrl: "https://example.com/v1",
    api: "openai-completions",
    apiKey: "relay-auth-key",
    modelIds: ["relay-a", "relay-b"],
    defaultModel: "relay-b"
  });
});

test("resolveExistingPiApiConfig leaves unrecognized current-provider fields empty", () => {
  assert.deepEqual(resolveExistingPiApiConfig({
    providers: {
      other: {
        baseUrl: "https://other.example/v1",
        api: "openai-responses",
        apiKey: "other-key",
        models: [{ id: "other-model" }]
      }
    }
  }, {
    defaultProvider: "missing"
  }), {
    providerId: "",
    baseUrl: "",
    api: "",
    apiKey: "",
    modelIds: [],
    defaultModel: ""
  });
});
