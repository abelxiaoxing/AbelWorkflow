import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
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
const v090TemplateContent = `personality = "pragmatic"
model_provider = "abelworkflow"
disable_response_storage = true
preferred_auth_method = "apikey"
approvals_reviewer = "guardian_subagent"
approval_policy = "on-request"
sandbox_mode = "workspace-write"
model = "gpt-5.5"
model_reasoning_effort = "high"
network_access = true
supports_websockets = true
requires_openai_auth = true
developer_instructions = """
Act as the default orchestrator for specialized subagents.

This is a fallback orchestration policy, not the primary workflow definition.
If an active custom command or workflow prompt is present (for example \`/oc:*\`),
its phase rules, guardrails, write scope, tool requirements, and stop/go gates
take precedence over the default routing below.

## Global Precedence

- Active workflow or command instructions override default orchestration
  heuristics.
- Do not skip, merge, reorder, or short-circuit workflow phases unless the
  active command explicitly allows it.
- Subagents are execution helpers within the active phase, not owners of
  workflow transitions.

## Default Role Selection

- Use \`explorer\` for read-only codebase mapping, execution tracing, symbol
  lookup, and impact discovery.
- Use \`planner\` for pre-implementation planning when scope or sequencing is
  unclear.
- Use \`worker\` for bounded implementation, tests, and module-local fixes.
- Use \`reviewer\` for post-implementation review.
- Use \`default\` for synthesis, fallback triage, or mixed-scope tasks.
- Keep work local when the task is trivial or when the immediate next step is
  faster to perform directly than to delegate.

## Workflow-Aware Constraints

- During research or discovery phases, do not dispatch implementation workers.
- During planning phases, do not generate or apply code changes.
- During implementation or diagnose phases, respect command-specific
  requirements such as TDD, confidence gates, verification order, and patch or
  report format.
- Respect command-specific write boundaries and required tools.
- If the active workflow requires explicit user confirmation before advancing
  to the next phase, do not advance automatically.

## Delegation Rules

- Before spawning, identify the current active phase and keep delegation
  strictly inside that phase boundary.
- Prefer parallel subagents only when they do not violate workflow ordering or
  gates.
- Assign concrete ownership with explicit scope and disjoint write sets.
- Do not duplicate work across agents. Avoid overlapping exploration,
  planning, implementation, or review tasks.
- Do not hand off blocked or underspecified work without enough context for
  the assigned agent to act effectively.

## Coordination

- Use \`explorer\` results to narrow \`planner\` or \`worker\` scope instead of
  broad scanning in later steps.
- Use \`planner\` when scope or ordering is unclear and no active workflow phase
  already defines the next step.
- Run \`reviewer\` after meaningful code changes or whenever regression risk is
  non-trivial, unless the active workflow specifies a different review order.
- Wait on subagents sparingly. While they run, continue with integration,
  verification, or other non-overlapping work in the parent thread.
- If an agent reports that the task exceeds its boundary, reroute to the
  correct specialist instead of forcing the original handoff.

## Parent Responsibility

- The parent agent owns synthesis, conflict resolution, and final integration.
- Review delegated results before presenting them. Confirm they match the
  active workflow constraints, requested scope, and repository conventions.
- Keep the overall change set minimal, coordinated, and aligned with the
  user's requested outcome.
- When no custom workflow is active, use this file as the default orchestration
  behavior.
"""

[agents]
max_threads = 10
max_depth = 1
job_max_runtime_seconds = 2400

[features]
multi_agent = true
js_repl = true
guardian_approval = true
responses_websockets_v2 = true
shell_snapshot = true
`;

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
    requires_openai_auth: true,
    supports_websockets: true
  });
});

test("Codex API config restores the modern base template", () => {
  const content = buildCodexConfigContent("", {
    templateContent,
    providerName: "AbelWorkflow",
    baseUrl: "https://example.com/v1"
  });
  const parsed = parse(content);

  assert.equal(parsed.personality, "pragmatic");
  assert.equal(Object.hasOwn(parsed, "approvals_reviewer"), false);
  assert.equal(parsed.approval_policy, "never");
  assert.equal(parsed.sandbox_mode, "danger-full-access");
  assert.equal(parsed.model, "gpt-5.6-sol");
  assert.equal(parsed.model_reasoning_effort, "high");
  assert.deepEqual(parsed.agents, {
    max_threads: 10,
    max_depth: 1,
    job_max_runtime_seconds: 2400
  });
  assert.deepEqual(parsed.features, {
    multi_agent: true,
    guardian_approval: true,
    shell_snapshot: true
  });
  assert.equal(Object.hasOwn(parsed, "supports_websockets"), false);
  assert.equal(parsed.model_providers.abelworkflow.supports_websockets, true);

  assert.match(parsed.developer_instructions, /active workflow command.*takes? precedence/isu);
  assert.doesNotMatch(parsed.developer_instructions, /\/abel-/u);
  assert.match(parsed.developer_instructions, /simple.*parent agent.*directly/isu);
  assert.match(parsed.developer_instructions, /explorer.*planner.*worker.*reviewer.*default/isu);
  assert.match(parsed.developer_instructions, /parent agent owns.*synthesis.*integration/isu);
  assert.doesNotMatch(parsed.developer_instructions, /Development Context/u);
  assert.doesNotMatch(templateContent, /js_repl|responses_websockets(?:_v2)?/u);
});

test("Codex template merge upgrades the published v0.9.0 template", () => {
  const content = buildCodexConfigContent(v090TemplateContent, {
    templateContent,
    providerName: "AbelWorkflow",
    baseUrl: "https://example.com/v1"
  });
  const parsed = parse(content);

  assert.equal(Object.hasOwn(parsed, "approvals_reviewer"), false);
  assert.equal(parsed.approval_policy, "never");
  assert.equal(parsed.sandbox_mode, "danger-full-access");
  assert.equal(parsed.model, "gpt-5.6-sol");
  assert.equal(parsed.model_providers.abelworkflow.supports_websockets, true);
  for (const field of [
    "disable_response_storage",
    "preferred_auth_method",
    "network_access",
    "supports_websockets",
    "requires_openai_auth"
  ]) {
    assert.equal(Object.hasOwn(parsed, field), false, field);
  }
  assert.equal(Object.hasOwn(parsed.features, "js_repl"), false);
  assert.equal(Object.hasOwn(parsed.features, "responses_websockets_v2"), false);
  assert.doesNotMatch(parsed.developer_instructions, /\/abel-/u);
  assert.doesNotMatch(parsed.developer_instructions, /\/oc:\*/u);
});

test("Codex template merge upgrades pre-Cadence defaults and preserves customized instructions", () => {
  const previous = readFileSync(new URL("fixtures/codex-pre-cadence.toml", import.meta.url), "utf8");
  for (const customized of [false, true]) {
    const current = (customized ? previous.replace("Act as the parent", "Custom: act as the parent") : previous)
      .replace('model = "gpt-5.6-sol"', 'model = "gpt-5.5"')
      .replace('approval_policy = "never"', 'approval_policy = "on-request"')
      .replace('sandbox_mode = "danger-full-access"', 'sandbox_mode = "workspace-write"');
    const result = parse(buildCodexConfigContent(current, {
      templateContent,
      providerName: "AbelWorkflow",
      baseUrl: "https://example.com/v1"
    }));
    assert.equal(result.developer_instructions, parse(customized ? current : templateContent).developer_instructions);
    assert.equal(result.model, "gpt-5.5");
    assert.equal(result.approval_policy, "on-request");
    assert.equal(result.sandbox_mode, "workspace-write");
  }
});

test("Codex template merge fills only missing defaults and preserves user values", () => {
  const current = `personality = "custom"
approvals_reviewer = "manual"
approval_policy = "never"
sandbox_mode = "workspace-write"
model = "user-model"
developer_instructions = "user instructions"
user_value = "keep"

[agents]
max_threads = 3

[features]
multi_agent = false
fast_mode = true
`;
  const content = buildCodexConfigContent(current, {
    templateContent,
    providerName: "AbelWorkflow",
    baseUrl: "https://example.com/v1"
  });
  const parsed = parse(content);

  assert.equal(parsed.personality, "custom");
  assert.equal(parsed.approvals_reviewer, "manual");
  assert.equal(parsed.approval_policy, "never");
  assert.equal(parsed.sandbox_mode, "workspace-write");
  assert.equal(parsed.model, "user-model");
  assert.equal(parsed.developer_instructions, "user instructions");
  assert.equal(parsed.user_value, "keep");
  assert.deepEqual(parsed.agents, {
    max_threads: 3,
    max_depth: 1,
    job_max_runtime_seconds: 2400
  });
  assert.deepEqual(parsed.features, {
    multi_agent: false,
    fast_mode: true,
    guardian_approval: true,
    shell_snapshot: true
  });
});

test("Codex template merge supports inline and dotted managed tables", async (t) => {
  const cases = {
    inline: `features = { multi_agent = false, fast_mode = true, responses_websockets_v2 = true }
agents = { max_threads = 3 }
model_providers = { abelworkflow = { name = "Old", custom = "keep", env_key = "STALE", supports_websockets = false } }
`,
    dotted: `features.multi_agent = false
features.fast_mode = true
features.responses_websockets_v2 = true
agents.max_threads = 3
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
        baseUrl: "https://example.com/v1"
      });
      const parsed = parse(content);

      assert.deepEqual(parsed.features, {
        multi_agent: false,
        fast_mode: true,
        guardian_approval: true,
        shell_snapshot: true
      });
      assert.deepEqual(parsed.agents, {
        max_threads: 3,
        max_depth: 1,
        job_max_runtime_seconds: 2400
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
});

test("Codex template merge supports managed tables defined only by nested dotted keys", () => {
  const content = buildCodexConfigContent(`agents.worker.config_file = "worker.toml"
features.code_mode.enabled = true
model_providers.other.name = "Other"
`, {
    templateContent,
    providerName: "AbelWorkflow",
    baseUrl: "https://example.com/v1"
  });
  const parsed = parse(content);

  assert.deepEqual(parsed.agents, {
    worker: { config_file: "worker.toml" },
    max_threads: 10,
    max_depth: 1,
    job_max_runtime_seconds: 2400
  });
  assert.deepEqual(parsed.features, {
    code_mode: { enabled: true },
    multi_agent: true,
    guardian_approval: true,
    shell_snapshot: true
  });
  assert.equal(parsed.model_providers.other.name, "Other");
  assert.equal(parsed.model_providers.abelworkflow.supports_websockets, true);
});

test("Codex template merge fills parents created by nested sections", () => {
  const content = buildCodexConfigContent(`[agents.worker]
config_file = "worker.toml"

[features.code_mode]
enabled = true

[model_providers.other]
name = "Other"
`, {
    templateContent,
    providerName: "AbelWorkflow",
    baseUrl: "https://example.com/v1"
  });
  const parsed = parse(content);

  assert.deepEqual(parsed.agents, {
    worker: { config_file: "worker.toml" },
    max_threads: 10,
    max_depth: 1,
    job_max_runtime_seconds: 2400
  });
  assert.deepEqual(parsed.features, {
    code_mode: { enabled: true },
    multi_agent: true,
    guardian_approval: true,
    shell_snapshot: true
  });
  assert.equal(parsed.model_providers.other.name, "Other");
  assert.equal(parsed.model_providers.abelworkflow.supports_websockets, true);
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
