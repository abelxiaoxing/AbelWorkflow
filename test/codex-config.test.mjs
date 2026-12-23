import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";

import { parse } from "smol-toml";
import {
  buildCodexConfigContent,
  resolveExistingCodexApiConfig
} from "../lib/providers/codex.mjs";

const templateContent = readFileSync(
  new URL("../lib/templates/codex/config-base.toml", import.meta.url),
  "utf8"
);
const agentTemplatesDir = new URL("../lib/templates/codex/agents/", import.meta.url);

test("Codex API config always manages the dedicated abelworkflow provider and user model", () => {
  const current = `model_provider = "user-provider"
model = "old-model"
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
    providerName: "AbelWorkflow",
    baseUrl: "https://new.example/v1",
    model: "gpt-6.1-sol"
  });
  const parsed = parse(content);

  assert.equal(parsed.model_provider, "abelworkflow");
  assert.equal(parsed.model, "gpt-6.1-sol");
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
    requires_openai_auth: true,
    supports_websockets: true
  });
});

test("Codex API config builds a clean base template with user-selected model", () => {
  const content = buildCodexConfigContent("", {
    templateContent,
    providerName: "AbelWorkflow",
    baseUrl: "https://example.com/v1",
    model: "gpt-custom-default"
  });
  const parsed = parse(content);

  assert.equal(Object.hasOwn(parsed, "personality"), false);
  assert.equal(Object.hasOwn(parsed, "approvals_reviewer"), false);
  assert.equal(Object.hasOwn(parsed, "agents"), false);
  assert.equal(Object.hasOwn(parsed, "features"), false);
  assert.equal(Object.hasOwn(parsed, "supports_websockets"), false);
  assert.equal(parsed.approval_policy, "never");
  assert.equal(parsed.sandbox_mode, "danger-full-access");
  assert.equal(parsed.model, "gpt-custom-default");
  assert.equal(parsed.model_reasoning_effort, "high");
  assert.equal(parsed.model_providers.abelworkflow.supports_websockets, true);
  assert.equal(parsed.model_providers.abelworkflow.wire_api, "responses");
  assert.equal(parsed.model_providers.abelworkflow.requires_openai_auth, true);

  assert.match(parsed.developer_instructions, /parent agent and orchestrator/iu);
  assert.match(parsed.developer_instructions, /explorer.*planner.*worker.*reviewer.*default/isu);
  assert.doesNotMatch(parsed.developer_instructions, /\/abel-|\/oc:\*|OpenSpec|active workflow command|Development Context/iu);
  assert.doesNotMatch(templateContent, /\bmodel\s*=/u);
  assert.doesNotMatch(templateContent, /personality|max_threads|max_depth|job_max_runtime_seconds|guardian_approval|js_repl|responses_websockets/u);
});

test("Bundled Codex subagent templates inherit parent model and omit obsolete fields", () => {
  const names = readdirSync(agentTemplatesDir)
    .filter((name) => name.endsWith(".toml"))
    .sort();
  assert.deepEqual(names, [
    "default.toml",
    "explorer.toml",
    "planner.toml",
    "reviewer.toml",
    "worker.toml"
  ]);

  for (const name of names) {
    const raw = readFileSync(new URL(name, agentTemplatesDir), "utf8");
    const parsed = parse(raw);
    assert.equal(parsed.name, name.replace(/\.toml$/u, ""), name);
    assert.equal(typeof parsed.description, "string", name);
    assert.ok(parsed.description.trim().length > 0, name);
    assert.equal(typeof parsed.developer_instructions, "string", name);
    assert.ok(parsed.developer_instructions.trim().length > 0, name);
    assert.equal(Object.hasOwn(parsed, "model"), false, `${name} must inherit parent model`);
    assert.equal(Object.hasOwn(parsed, "model_reasoning_effort"), false, `${name} must inherit parent reasoning effort`);
    assert.equal(Object.hasOwn(parsed, "sandbox_mode"), false, `${name} must omit ignored sandbox_mode`);
    assert.equal(Object.hasOwn(parsed, "nickname_candidates"), false, `${name} must omit redundant nickname_candidates`);
    assert.doesNotMatch(raw, /gpt-5|OpenSpec|AGENTS index|packet_id|agents_impact/iu, name);
  }
});

test("Codex template merge cleans obsolete fields and emptied sections automatically", () => {
  const current = `personality = "pragmatic"
model_provider = "abelworkflow"
disable_response_storage = true
preferred_auth_method = "apikey"
temp_env_key = "OLD_KEY"
approvals_reviewer = "guardian_subagent"
approval_policy = "never"
sandbox_mode = "danger-full-access"
model = "gpt-5.6-sol"
model_reasoning_effort = "high"
network_access = true
supports_websockets = true
requires_openai_auth = true
developer_instructions = "keep custom instructions"

[agents]
max_threads = 10
max_depth = 1
job_max_runtime_seconds = 2400

[features]
multi_agent = true
js_repl = true
guardian_approval = true
responses_websockets = true
responses_websockets_v2 = true
shell_snapshot = true
`;
  const content = buildCodexConfigContent(current, {
    templateContent,
    providerName: "AbelWorkflow",
    baseUrl: "https://example.com/v1",
    model: "gpt-6.1-sol"
  });
  const parsed = parse(content);

  assert.equal(parsed.model, "gpt-6.1-sol");
  assert.equal(parsed.developer_instructions, "keep custom instructions");
  assert.equal(parsed.approval_policy, "never");
  assert.equal(parsed.sandbox_mode, "danger-full-access");
  assert.equal(parsed.model_providers.abelworkflow.supports_websockets, true);
  for (const field of [
    "personality",
    "approvals_reviewer",
    "disable_response_storage",
    "preferred_auth_method",
    "temp_env_key",
    "network_access",
    "supports_websockets",
    "requires_openai_auth",
    "agents",
    "features"
  ]) {
    assert.equal(Object.hasOwn(parsed, field), false, field);
  }
  assert.doesNotMatch(content, /^\[(?:agents|features)\]$/mu);
});

test("Codex template merge preserves valid user settings and explicit feature opt-outs", () => {
  const current = `personality = "none"
approvals_reviewer = "auto_review"
approval_policy = "on-request"
sandbox_mode = "workspace-write"
model = "user-model"
developer_instructions = "user instructions"
user_value = "keep"

[agents]
max_concurrent_threads_per_session = 6
max_threads = 3
max_depth = 1
job_max_runtime_seconds = 1800

[features]
multi_agent = false
shell_snapshot = false
guardian_approval = false
fast_mode = true
responses_websockets_v2 = true
`;
  const content = buildCodexConfigContent(current, {
    templateContent,
    providerName: "AbelWorkflow",
    baseUrl: "https://example.com/v1"
  });
  const parsed = parse(content);

  assert.equal(parsed.personality, "none");
  assert.equal(parsed.approvals_reviewer, "auto_review");
  assert.equal(parsed.approval_policy, "on-request");
  assert.equal(parsed.sandbox_mode, "workspace-write");
  assert.equal(parsed.model, "user-model");
  assert.equal(parsed.model_reasoning_effort, "high");
  assert.equal(parsed.developer_instructions, "user instructions");
  assert.equal(parsed.user_value, "keep");
  assert.deepEqual(parsed.agents, {
    max_concurrent_threads_per_session: 6
  });
  assert.deepEqual(parsed.features, {
    multi_agent: false,
    shell_snapshot: false,
    guardian_approval: false,
    fast_mode: true
  });
});

test("Codex template merge cleans deprecated friendly personality", () => {
  const content = buildCodexConfigContent(`personality = "friendly"\nmodel = "m1"\n`, {
    templateContent,
    providerName: "AbelWorkflow",
    baseUrl: "https://example.com/v1",
    model: "m2"
  });
  const parsed = parse(content);

  assert.equal(Object.hasOwn(parsed, "personality"), false);
  assert.equal(parsed.model, "m2");
});

test("Codex template merge cleans inline and dotted obsolete tables cleanly", async (t) => {
  const cases = {
    inlineRetained: `features = { multi_agent = false, fast_mode = true, responses_websockets_v2 = true, shell_snapshot = true }
agents = { max_threads = 3, max_concurrent_threads_per_session = 4 }
model_providers = { abelworkflow = { name = "Old", custom = "keep", env_key = "STALE", supports_websockets = false } }
`,
    dottedRetained: `features.multi_agent = false
features.fast_mode = true
features.responses_websockets_v2 = true
features.shell_snapshot = true
agents.max_threads = 3
agents.max_concurrent_threads_per_session = 4
model_providers.abelworkflow.name = "Old"
model_providers.abelworkflow.custom = "keep"
model_providers.abelworkflow.env_key = "STALE"
model_providers.abelworkflow.supports_websockets = false
`
  };

  for (const [name, current] of Object.entries(cases)) {
    await t.test(name, () => {
      const content = buildCodexConfigContent(current, {
        templateContent,
        providerName: "AbelWorkflow",
        baseUrl: "https://example.com/v1",
        model: "gpt-6.1-sol"
      });
      const parsed = parse(content);

      assert.deepEqual(parsed.features, {
        multi_agent: false,
        fast_mode: true
      });
      assert.deepEqual(parsed.agents, {
        max_concurrent_threads_per_session: 4
      });
      assert.deepEqual(parsed.model_providers.abelworkflow, {
        name: "AbelWorkflow",
        custom: "keep",
        base_url: "https://example.com/v1",
        wire_api: "responses",
        requires_openai_auth: true,
        supports_websockets: true
      });
    });
  }

  await t.test("inline emptied tables are removed", () => {
    const content = buildCodexConfigContent(`features = { multi_agent = true, shell_snapshot = true }
agents = { max_threads = 10, max_depth = 1 }
`, {
      templateContent,
      providerName: "AbelWorkflow",
      baseUrl: "https://example.com/v1",
      model: "gpt-6.1-sol"
    });
    const parsed = parse(content);

    assert.equal(Object.hasOwn(parsed, "features"), false);
    assert.equal(Object.hasOwn(parsed, "agents"), false);
  });
});

test("Codex template merge preserves nested custom agent and feature tables", () => {
  const content = buildCodexConfigContent(`[agents]
max_threads = 10

[agents.worker]
config_file = "worker.toml"

[features]
shell_snapshot = true

[features.code_mode]
enabled = true

[model_providers.other]
name = "Other"
`, {
    templateContent,
    providerName: "AbelWorkflow",
    baseUrl: "https://example.com/v1",
    model: "gpt-6.1-sol"
  });
  const parsed = parse(content);

  assert.deepEqual(parsed.agents, {
    worker: { config_file: "worker.toml" }
  });
  assert.deepEqual(parsed.features, {
    code_mode: { enabled: true }
  });
  assert.equal(parsed.model_providers.other.name, "Other");
  assert.equal(parsed.model_providers.abelworkflow.supports_websockets, true);
});

test("Codex reads only the dedicated provider and top-level model while preserving the fixed auth key", () => {
  const existing = resolveExistingCodexApiConfig(`model_provider = "user-provider"
model = "gpt-6.1-sol"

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
    model: "gpt-6.1-sol",
    envKey: "OPENAI_API_KEY",
    apiKey: "secret"
  });
});

test("Codex API config rejects empty model when explicitly supplied", () => {
  for (const blank of ["", "   "]) {
    assert.throws(() => buildCodexConfigContent("", {
      templateContent,
      providerName: "AbelWorkflow",
      baseUrl: "https://example.com/v1",
      model: blank
    }), /Codex model is required/u);
  }
});

test("Codex API config fails closed on invalid TOML", () => {
  assert.throws(() => buildCodexConfigContent("model = [\n", {
    providerName: "AbelWorkflow",
    baseUrl: "https://example.com/v1"
  }));
  assert.throws(() => resolveExistingCodexApiConfig("model = [\n"));
});

test("Codex API config fails closed on incompatible table values", () => {
  for (const content of [
    "model_providers = []\n",
    "model_providers = \"user value\"\n",
    "model_providers = { abelworkflow = [] }\n",
    "model_providers = { abelworkflow = \"user value\" }\n",
    "agents = []\n",
    "features = \"bad\"\n"
  ]) {
    assert.throws(() => buildCodexConfigContent(content, {
      providerName: "AbelWorkflow",
      baseUrl: "https://example.com/v1"
    }), /must be a TOML table/u);
  }
});
