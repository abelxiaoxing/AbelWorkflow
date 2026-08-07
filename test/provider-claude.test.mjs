import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  buildClaudeApiSettings,
  persistClaudeConfiguration
} from "../lib/providers/claude.mjs";

const templatePermissionWhitelist = [
  "Bash",
  "Skill",
  "Read",
  "Agent",
  "Write",
  "Edit",
  "Glob",
  "Grep",
  "WebFetch",
  "WebSearch",
  "NotebookEdit",
  "TaskCreate",
  "TaskGet",
  "TaskUpdate",
  "TaskList"
];

test("Claude API update preserves unrelated values and removes a competing auth token", () => {
  const current = {
    unknown: { keep: true },
    includeCoAuthoredBy: true,
    attribution: { commit: "Custom attribution" },
    permissions: { allow: ["CustomPermission"], deny: ["CustomDeny"] },
    hooks: { Stop: [{ hooks: [] }] },
    env: {
      DISABLE_TELEMETRY: "1",
      DISABLE_ERROR_REPORTING: "1",
      API_TIMEOUT_MS: "7654321",
      HTTPS_PROXY: "http://127.0.0.1:7890",
      CUSTOM_ENV: "keep",
      ANTHROPIC_AUTH_TOKEN: "keep-token",
      ANTHROPIC_DEFAULT_OPUS_MODEL: "opus-route",
      ANTHROPIC_DEFAULT_SONNET_MODEL: "sonnet-route",
      ANTHROPIC_DEFAULT_HAIKU_MODEL: "haiku-route",
      CLAUDE_CODE_SUBAGENT_MODEL: "subagent-route"
    }
  };
  const next = buildClaudeApiSettings(current, {
    baseUrl: "https://relay.example",
    key: "new-secret",
    model: "  claude-custom  "
  });

  assert.equal(next.includeCoAuthoredBy, undefined);
  assert.deepEqual(next.attribution, {
    commit: "Custom attribution",
    pr: "",
    sessionUrl: false
  });
  assert.deepEqual(next.permissions, current.permissions);
  assert.deepEqual(next.hooks, current.hooks);
  assert.deepEqual(next.unknown, { keep: true });
  assert.equal(next.env.DISABLE_TELEMETRY, undefined);
  assert.equal(next.env.DISABLE_ERROR_REPORTING, undefined);
  assert.equal(next.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, "1");
  assert.equal(next.env.API_TIMEOUT_MS, "7654321");
  assert.equal(next.env.HTTPS_PROXY, "http://127.0.0.1:7890");
  assert.equal(next.env.CUSTOM_ENV, "keep");
  assert.equal(next.env.ANTHROPIC_API_KEY, "new-secret");
  assert.equal(next.env.ANTHROPIC_AUTH_TOKEN, undefined);
  assert.equal(next.env.ANTHROPIC_MODEL, "claude-custom");
  assert.equal(next.env.ANTHROPIC_DEFAULT_OPUS_MODEL, "claude-custom");
  assert.equal(next.env.ANTHROPIC_DEFAULT_SONNET_MODEL, "claude-custom");
  assert.equal(next.env.ANTHROPIC_DEFAULT_HAIKU_MODEL, "claude-custom");
  assert.equal(next.env.CLAUDE_CODE_SUBAGENT_MODEL, "claude-custom");
});

test("Claude API update rejects malformed and credential-bearing Base URLs", () => {
  for (const baseUrl of [
    "not a url",
    "/relative",
    "ftp://relay.example",
    "https://user@relay.example",
    "https://user:secret@relay.example"
  ]) {
    assert.throws(() => buildClaudeApiSettings({}, {
      baseUrl,
      key: "secret",
      model: "claude-custom"
    }), /HTTP\(S\).*URL/u, baseUrl);
  }
});

test("fresh Claude API settings apply the personal defaults template", () => {
  const result = buildClaudeApiSettings({}, {
    baseUrl: "https://relay.example",
    key: "new-secret",
    model: "claude-custom"
  });

  assert.equal(result.$schema, "https://json.schemastore.org/claude-code-settings.json");
  assert.equal(result.includeCoAuthoredBy, undefined);
  assert.deepEqual(result.attribution, {
    commit: "",
    pr: "",
    sessionUrl: false
  });
  assert.deepEqual(result.hooks, {});
  assert.equal(result.alwaysThinkingEnabled, true);
  assert.equal(result.language, "Chinese");
  assert.deepEqual(result.permissions, {
    allow: templatePermissionWhitelist,
    deny: []
  });
  assert.equal(result.env.DISABLE_TELEMETRY, undefined);
  assert.equal(result.env.DISABLE_ERROR_REPORTING, undefined);
  assert.equal(result.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, "1");
  assert.equal(result.env.API_TIMEOUT_MS, "1000000");
  assert.equal(result.env.ANTHROPIC_BASE_URL, "https://relay.example");
  assert.equal(result.env.ANTHROPIC_API_KEY, "new-secret");
  for (const field of [
    "ANTHROPIC_MODEL",
    "ANTHROPIC_DEFAULT_OPUS_MODEL",
    "ANTHROPIC_DEFAULT_SONNET_MODEL",
    "ANTHROPIC_DEFAULT_HAIKU_MODEL",
    "CLAUDE_CODE_SUBAGENT_MODEL"
  ]) {
    assert.equal(result.env[field], "claude-custom");
  }
});

test("partial permissions keep other fields and fall back to the template whitelist", () => {
  const next = buildClaudeApiSettings({ permissions: { defaultMode: "acceptEdits" } }, {
    baseUrl: "https://relay.example",
    key: "secret",
    model: "claude-custom"
  });

  assert.equal(next.permissions.defaultMode, "acceptEdits");
  assert.deepEqual(next.permissions.allow, templatePermissionWhitelist);
  assert.deepEqual(next.permissions.deny, []);
});

test("Claude API config fails closed on malformed template objects", () => {
  for (const settings of [{ permissions: [] }, { attribution: [] }]) {
    assert.throws(() => buildClaudeApiSettings(settings, {
      baseUrl: "https://relay.example",
      key: "secret",
      model: "claude-custom"
    }), /Claude settings (?:permissions|attribution) must contain a JSON object/u);
  }
});

test("Claude settings use sensitive writes without mutating global onboarding state", {
  skip: process.platform === "win32"
}, async () => {
  const root = await mkdtemp(join(tmpdir(), "abelworkflow-provider-claude-"));
  const metaPath = join(root, ".claude.json");
  const paths = {
    homeDir: root,
    claudeSettingsPath: join(root, ".claude", "settings.json")
  };
  await mkdir(join(root, ".claude"), { recursive: true });
  await writeFile(paths.claudeSettingsPath, "{}\n", { mode: 0o644 });
  await writeFile(metaPath, "{}\n", { mode: 0o644 });

  try {
    await persistClaudeConfiguration(paths, {
      baseUrl: "https://relay.example",
      key: "secret",
      model: "claude-custom"
    });

    assert.equal((await stat(paths.claudeSettingsPath)).mode & 0o777, 0o600);
    assert.equal(JSON.parse(await readFile(paths.claudeSettingsPath)).env.ANTHROPIC_API_KEY, "secret");
    assert.equal(await readFile(metaPath, "utf8"), "{}\n");
    assert.equal((await stat(metaPath)).mode & 0o777, 0o644);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Claude rejects non-object settings without overwriting them", async () => {
  const root = await mkdtemp(join(tmpdir(), "abelworkflow-provider-claude-invalid-"));
  const paths = { homeDir: root, claudeSettingsPath: join(root, ".claude", "settings.json") };
  await mkdir(join(root, ".claude"));
  await writeFile(paths.claudeSettingsPath, "[]\n", { mode: 0o600 });
  try {
    await assert.rejects(persistClaudeConfiguration(paths, {
      baseUrl: "https://relay.example",
      key: "secret",
      model: "claude-custom"
    }), /Claude settings must contain a JSON object/u);
    assert.equal(await readFile(paths.claudeSettingsPath, "utf8"), "[]\n");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
