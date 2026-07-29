import * as p from "@clack/prompts";
import {
  assertPlainObject,
  readJsonFileSafe,
  withFileTransaction
} from "../config/store.mjs";
import { maskSecret, pathToLabel } from "../paths.mjs";
import { normalizeHttpBaseUrl } from "./url.mjs";

function getExistingClaudeApiConfig(settings) {
  assertPlainObject(settings, "Claude settings");
  const env = settings.env === undefined ? {} : assertPlainObject(settings.env, "Claude settings env");
  return {
    baseUrl: env.ANTHROPIC_BASE_URL || "https://api.anthropic.com",
    key: env.ANTHROPIC_API_KEY || "",
    model: typeof env.ANTHROPIC_MODEL === "string" ? env.ANTHROPIC_MODEL : ""
  };
}

function buildClaudeApiSettings(settings, {
  baseUrl,
  key,
  model
}) {
  assertPlainObject(settings, "Claude settings");
  const env = settings.env === undefined ? {} : assertPlainObject(settings.env, "Claude settings env");
  const nextSettings = {
    ...settings,
    env: {
      ...env,
      ANTHROPIC_BASE_URL: normalizeHttpBaseUrl(baseUrl),
      ANTHROPIC_API_KEY: key,
      ANTHROPIC_MODEL: String(model).trim()
    }
  };
  delete nextSettings.env.ANTHROPIC_AUTH_TOKEN;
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
    existingValue: existing.key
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
