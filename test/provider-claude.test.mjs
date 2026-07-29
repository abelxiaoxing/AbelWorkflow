import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  buildClaudeApiSettings,
  persistClaudeConfiguration
} from "../lib/providers/claude.mjs";

test("Claude API update preserves unrelated values and removes a competing auth token", () => {
  const current = {
    unknown: { keep: true },
    permissions: { allow: ["CustomPermission"], deny: ["CustomDeny"] },
    hooks: { Stop: [{ hooks: [] }] },
    env: {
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

  assert.deepEqual(next.permissions, current.permissions);
  assert.deepEqual(next.hooks, current.hooks);
  assert.deepEqual(next.unknown, { keep: true });
  assert.equal(next.env.API_TIMEOUT_MS, "7654321");
  assert.equal(next.env.HTTPS_PROXY, "http://127.0.0.1:7890");
  assert.equal(next.env.CUSTOM_ENV, "keep");
  assert.equal(next.env.ANTHROPIC_API_KEY, "new-secret");
  assert.equal(next.env.ANTHROPIC_AUTH_TOKEN, undefined);
  assert.equal(next.env.ANTHROPIC_MODEL, "claude-custom");
  assert.equal(next.env.ANTHROPIC_DEFAULT_OPUS_MODEL, "opus-route");
  assert.equal(next.env.ANTHROPIC_DEFAULT_SONNET_MODEL, "sonnet-route");
  assert.equal(next.env.ANTHROPIC_DEFAULT_HAIKU_MODEL, "haiku-route");
  assert.equal(next.env.CLAUDE_CODE_SUBAGENT_MODEL, "subagent-route");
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

test("fresh Claude API settings contain only API onboarding env fields", () => {
  const result = buildClaudeApiSettings({}, {
    baseUrl: "https://relay.example",
    key: "new-secret",
    model: "claude-custom"
  });

  assert.deepEqual(result, {
    env: {
      ANTHROPIC_BASE_URL: "https://relay.example",
      ANTHROPIC_API_KEY: "new-secret",
      ANTHROPIC_MODEL: "claude-custom"
    }
  });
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
