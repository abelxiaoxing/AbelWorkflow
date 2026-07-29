import assert from "node:assert/strict";
import test from "node:test";

import { parse } from "smol-toml";
import {
  buildCodexConfigContent,
  resolveExistingCodexApiConfig
} from "../lib/providers/codex.mjs";

test("Codex API config always manages the dedicated abelworkflow provider", () => {
  const current = `model_provider = "user-provider"
model = "user-model"
approval_policy = "never"
created_at = 1979-05-27T07:32:00.123456Z # preserve exact timestamp
preferred_auth_method = "chatgpt"
temp_env_key = "STALE_TOP_LEVEL_KEY"

[model_providers.user-provider]
name = "User Provider"
base_url = "https://user.example/v1"
custom = "keep"

[model_providers.abelworkflow]
name = "Old AbelWorkflow"
base_url = "https://old.example/v1"
custom = "keep-managed-extra"
env_key = "STALE_PROVIDER_KEY"
temp_env_key = "STALE_TEMP_KEY"
supports_websockets = true
`;
  const content = buildCodexConfigContent(current, {
    providerId: "user-provider",
    providerName: "AbelWorkflow",
    baseUrl: "https://new.example/v1"
  });
  const parsed = parse(content);

  assert.equal(parsed.model_provider, "abelworkflow");
  assert.equal(parsed.model, "user-model");
  assert.equal(parsed.approval_policy, "never");
  assert.match(content, /created_at = 1979-05-27T07:32:00\.123456Z # preserve exact timestamp/u);
  assert.match(content, /custom = "keep"/u);
  assert.equal(Object.hasOwn(parsed, "preferred_auth_method"), false);
  assert.equal(Object.hasOwn(parsed, "temp_env_key"), false);
  assert.deepEqual(parsed.model_providers["user-provider"], {
    name: "User Provider",
    base_url: "https://user.example/v1",
    custom: "keep"
  });
  assert.deepEqual(parsed.model_providers.abelworkflow, {
    name: "AbelWorkflow",
    base_url: "https://new.example/v1",
    custom: "keep-managed-extra",
    wire_api: "responses",
    requires_openai_auth: true
  });
});

test("Codex API config does not inject template globals or WebSocket claims", () => {
  const templateContent = `personality = "pragmatic"
model = "template-model"
sandbox_mode = "danger-full-access"
approval_policy = "on-request"
model_reasoning_effort = "high"
developer_instructions = "template instructions"

[features]
multi_agent = true
`;
  const content = buildCodexConfigContent("user_value = \"keep\"\n", {
    templateContent,
    mergeMissingTemplateDefaults: true,
    includeSubagentDefaults: true,
    providerName: "AbelWorkflow",
    baseUrl: "https://example.com/v1"
  });
  const parsed = parse(content);

  assert.deepEqual(Object.keys(parsed).sort(), [
    "model_provider",
    "model_providers",
    "user_value"
  ]);
  assert.equal(parsed.user_value, "keep");
  assert.equal(Object.hasOwn(parsed.model_providers.abelworkflow, "supports_websockets"), false);
});

test("Codex reads only the dedicated provider while preserving the fixed auth key", () => {
  const existing = resolveExistingCodexApiConfig(`model_provider = "user-provider"

[model_providers.user-provider]
name = "User Provider"
base_url = "https://user.example/v1"

[model_providers.abelworkflow]
name = "AbelWorkflow"
base_url = "https://abel.example/v1"
`, {
    OPENAI_API_KEY: "secret"
  });

  assert.deepEqual(existing, {
    providerId: "abelworkflow",
    providerName: "AbelWorkflow",
    baseUrl: "https://abel.example/v1",
    envKey: "OPENAI_API_KEY",
    apiKey: "secret"
  });
});

test("Codex API config fails closed on invalid TOML", () => {
  assert.throws(() => buildCodexConfigContent("model = [\n", {
    providerName: "AbelWorkflow",
    baseUrl: "https://example.com/v1"
  }));
  assert.throws(() => resolveExistingCodexApiConfig("model = [\n"));
});

test("Codex API config fails closed on incompatible provider values", () => {
  for (const content of [
    "model_providers = []\n",
    "model_providers = \"user value\"\n",
    "model_providers = { abelworkflow = [] }\n",
    "model_providers = { abelworkflow = \"user value\" }\n"
  ]) {
    assert.throws(() => buildCodexConfigContent(content, {
      providerName: "AbelWorkflow",
      baseUrl: "https://example.com/v1"
    }), /must be a TOML table/u);
  }
});
