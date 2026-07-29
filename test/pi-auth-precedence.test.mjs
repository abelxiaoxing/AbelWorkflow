import test from "node:test";
import assert from "node:assert/strict";

import { resolveExistingPiApiConfig } from "../lib/providers/pi.mjs";

const settings = { defaultProvider: "abelworkflow", defaultModel: "relay-model" };

test("resolveExistingPiApiConfig uses an auth-only API key", () => {
  const config = resolveExistingPiApiConfig({
    providers: { abelworkflow: { models: [{ id: "relay-model" }] } }
  }, settings, {
    abelworkflow: { type: "api_key", key: "auth-only-key" }
  });

  assert.equal(config.apiKey, "auth-only-key");
});

test("resolveExistingPiApiConfig prefers auth over a stale models API key", () => {
  const config = resolveExistingPiApiConfig({
    providers: {
      abelworkflow: { apiKey: "stale-models-key", models: [{ id: "relay-model" }] }
    }
  }, settings, {
    abelworkflow: { type: "api_key", key: "fresh-auth-key" }
  });

  assert.equal(config.apiKey, "fresh-auth-key");
});

test("resolveExistingPiApiConfig never reads plaintext credentials from models", () => {
  const modelsConfig = {
    providers: {
      abelworkflow: { apiKey: "models-key", models: [{ id: "relay-model" }] }
    }
  };
  const authCases = [
    { label: "invalid credential", auth: { abelworkflow: "invalid" } },
    { label: "empty API key", auth: { abelworkflow: { type: "api_key", key: "" } } },
    { label: "non-string API key", auth: { abelworkflow: { type: "api_key", key: 123 } } },
    { label: "non-API-key credential", auth: { abelworkflow: { type: "oauth", key: "oauth-key" } } }
  ];

  for (const { label, auth } of authCases) {
    assert.equal(
      resolveExistingPiApiConfig(modelsConfig, settings, auth).apiKey,
      "",
      label
    );
  }
});
