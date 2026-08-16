import * as p from "@clack/prompts";
import {
  assertPlainObject,
  readJsonFileSafe,
  withFileTransaction
} from "../config/store.mjs";
import { maskSecret, pathToLabel } from "../paths.mjs";
import { normalizeHttpBaseUrl } from "./url.mjs";

const claudeModelEnvKeys = [
  "ANTHROPIC_MODEL",
  "ANTHROPIC_DEFAULT_OPUS_MODEL",
  "ANTHROPIC_DEFAULT_SONNET_MODEL",
  "ANTHROPIC_DEFAULT_HAIKU_MODEL",
  "CLAUDE_CODE_SUBAGENT_MODEL"
];
const defaultClaudeSettings = {
  $schema: "https://json.schemastore.org/claude-code-settings.json",
  attribution: {
    commit: "",
    pr: "",
    sessionUrl: false
  },
  env: {
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    API_TIMEOUT_MS: "1000000"
  },
  permissions: {
    allow: [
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
    ],
    deny: []
  },
  hooks: {},
  alwaysThinkingEnabled: true,
  language: "Chinese"
};

function assertClaudeApiKey(value, label) {
  if (value !== undefined && typeof value !== "string") {
    throw new TypeError(`${label} must be a string or undefined`);
  }
}

function getExistingClaudeApiConfig(settings) {
  const env = settings.env === undefined ? {} : assertPlainObject(settings.env, "Claude settings env");
  assertClaudeApiKey(env.ANTHROPIC_API_KEY, "Claude settings env ANTHROPIC_API_KEY");
  return {
    baseUrl: env.ANTHROPIC_BASE_URL || "https://api.anthropic.com",
    key: env.ANTHROPIC_API_KEY || "",
    model: claudeModelEnvKeys.map((field) => env[field]).find((value) => typeof value === "string" && value) || ""
  };
}

function buildClaudeApiSettings(settings, {
  baseUrl,
  key,
  model
}) {
  assertPlainObject(settings, "Claude settings");
  const env = settings.env === undefined ? {} : assertPlainObject(settings.env, "Claude settings env");
  assertClaudeApiKey(env.ANTHROPIC_API_KEY, "Claude settings env ANTHROPIC_API_KEY");
  assertClaudeApiKey(key, "Claude API key");
  const permissions = settings.permissions === undefined
    ? {}
    : assertPlainObject(settings.permissions, "Claude settings permissions");
  const attribution = settings.attribution === undefined
    ? {}
    : assertPlainObject(settings.attribution, "Claude settings attribution");
  const nextSettings = {
    ...defaultClaudeSettings,
    ...settings,
    attribution: {
      ...defaultClaudeSettings.attribution,
      ...attribution
    },
    env: {
      ...defaultClaudeSettings.env,
      ...env,
      ANTHROPIC_BASE_URL: normalizeHttpBaseUrl(baseUrl)
    },
    permissions: {
      ...defaultClaudeSettings.permissions,
      ...permissions,
      allow: Array.isArray(permissions.allow) ? permissions.allow : [...defaultClaudeSettings.permissions.allow],
      deny: Array.isArray(permissions.deny) ? permissions.deny : [...defaultClaudeSettings.permissions.deny]
    }
  };
  if (key === undefined) delete nextSettings.env.ANTHROPIC_API_KEY;
  else nextSettings.env.ANTHROPIC_API_KEY = key;
  delete nextSettings.includeCoAuthoredBy;
  delete nextSettings.env.ANTHROPIC_AUTH_TOKEN;
  delete nextSettings.env.DISABLE_TELEMETRY;
  delete nextSettings.env.DISABLE_ERROR_REPORTING;
  for (const field of claudeModelEnvKeys) {
    nextSettings.env[field] = String(model).trim();
  }
  return nextSettings;
}

async function persistClaudeConfiguration(paths, intent) {
  return withFileTransaction([{
    path: paths.claudeSettingsPath,
    safeRoot: paths.homeDir,
    sensitive: true
  }], async (transaction) => {
    const settings = transaction.readJson(paths.claudeSettingsPath, {});
    assertPlainObject(settings, "Claude settings");
    await transaction.writeJson(
      paths.claudeSettingsPath,
      buildClaudeApiSettings(settings, intent)
    );
  });
}

async function configureClaudeApi(paths, promptApi, runtime = {}) {
  const text = runtime.text ?? p.text;
  const log = runtime.log ?? p.log;
  const { assertNotCancelled, passwordOrExisting } = promptApi;
  const settings = await readJsonFileSafe(paths.claudeSettingsPath, {}, {
    safeRoot: paths.homeDir,
    sensitive: true
  });
  assertPlainObject(settings, "Claude settings");
  const existing = getExistingClaudeApiConfig(settings);

  const baseUrlInput = await text({
    message: "Claude Code Base URL",
    initialValue: existing.baseUrl,
    validate: (value) => {
      try {
        normalizeHttpBaseUrl(value);
      } catch (error) {
        return error.message;
      }
    }
  });
  assertNotCancelled(baseUrlInput);
  const baseUrl = normalizeHttpBaseUrl(baseUrlInput);

  const finalKey = await passwordOrExisting({
    message: "Claude Code API Key",
    existingValue: existing.key,
    requiredMessage: existing.key ? null : "API Key 不能为空"
  });

  const model = await text({
    message: "Claude Code 模型",
    initialValue: existing.model || undefined,
    validate: (value) => String(value || "").trim() ? undefined : "不能为空"
  });
  assertNotCancelled(model);

  await persistClaudeConfiguration(paths, {
    baseUrl,
    key: finalKey,
    model: String(model).trim()
  });

  log.step(`已更新 ${pathToLabel(paths.claudeSettingsPath, paths.homeDir)} (${maskSecret(finalKey)})`);
}

export {
  buildClaudeApiSettings,
  configureClaudeApi,
  persistClaudeConfiguration
};
