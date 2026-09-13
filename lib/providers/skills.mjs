import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as p from "@clack/prompts";
import { readDotenvFile, updateDotenvFile } from "../config/store.mjs";
import { pathToLabel } from "../paths.mjs";
import {
  normalizeHttpBaseUrl,
  promptBaseUrlOptions,
  resolvePromptedBaseUrl
} from "./url.mjs";

const grokDefaults = Object.freeze(JSON.parse(readFileSync(
  new URL("../../skills/grok-search/defaults.json", import.meta.url),
  "utf8"
)));

function readSkillEnvFile(path, safeRoot) {
  return readDotenvFile(path, { safeRoot, sensitive: true });
}

async function updateSkillEnvFile(path, updates, safeRoot) {
  return updateDotenvFile(path, updates, { safeRoot, sensitive: true });
}

async function configureGrokSearchEnv(paths, withSkillPresent, promptApi, runtime = {}) {
  const {
    assertNotCancelled,
    confirmOrCancel,
    passwordOrExisting,
    required
  } = promptApi;
  const text = runtime.text ?? p.text;
  const log = runtime.log ?? p.log;
  return withSkillPresent(paths, async (guard) => {
    await guard();
    const envPath = join(paths.agentsDir, "skills", "grok-search", ".env");
    const existing = await readSkillEnvFile(envPath, paths.agentsDir);
    const grokApiUrlPrompt = {
      message: "Grok API URL",
      existingValue: existing.GROK_API_URL,
      placeholder: "https://api.x.ai/v1",
      normalize: normalizeHttpBaseUrl
    };
    const tavilyApiUrlPrompt = {
      message: "Tavily API URL",
      existingValue: existing.TAVILY_API_URL,
      placeholder: "https://api.tavily.com",
      normalize: normalizeHttpBaseUrl
    };
    const baseUrlInput = await text(promptBaseUrlOptions(grokApiUrlPrompt));
    assertNotCancelled(baseUrlInput);
    const baseUrl = resolvePromptedBaseUrl(baseUrlInput, grokApiUrlPrompt);

    const finalApiKey = await passwordOrExisting({
      message: "Grok API Key",
      existingValue: existing.GROK_API_KEY,
      requiredMessage: "Grok API Key 不能为空"
    });

    const model = await text({
      message: "Grok 默认模型",
      initialValue: existing.GROK_MODEL || grokDefaults.model,
      validate: required()
    });
    assertNotCancelled(model);

    const useTavily = await confirmOrCancel({
      message: "是否同时配置 Tavily 作为额外搜索源？",
      initialValue: Boolean(existing.TAVILY_API_KEY)
    });

    const tavilyUrl = useTavily ? await text(promptBaseUrlOptions(tavilyApiUrlPrompt)) : null;
    if (useTavily) assertNotCancelled(tavilyUrl);
    const normalizedTavilyUrl = useTavily
      ? resolvePromptedBaseUrl(tavilyUrl, tavilyApiUrlPrompt)
      : null;

    const finalTavilyKey = useTavily
      ? await passwordOrExisting({
          message: "Tavily API Key",
          existingValue: existing.TAVILY_API_KEY,
          requiredMessage: "Tavily API Key 不能为空"
        })
      : null;

    await guard();
    await updateSkillEnvFile(envPath, {
      GROK_API_URL: baseUrl,
      GROK_API_KEY: finalApiKey,
      GROK_MODEL: String(model).trim(),
      TAVILY_API_URL: normalizedTavilyUrl,
      TAVILY_API_KEY: finalTavilyKey,
      TAVILY_ENABLED: useTavily ? "true" : null
    }, paths.agentsDir);

    log.step(`已写入 ${pathToLabel(envPath)}`);
  });
}

async function configureContext7Env(paths, withSkillPresent, promptApi, runtime = {}) {
  const { passwordOrExisting } = promptApi;
  const log = runtime.log ?? p.log;
  return withSkillPresent(paths, async (guard) => {
    await guard();
    const envPath = join(paths.agentsDir, "skills", "context7-auto-research", ".env");
    const existing = await readSkillEnvFile(envPath, paths.agentsDir);
    const finalApiKey = await passwordOrExisting({
      message: "Context7 API Key（可选）",
      existingValue: existing.CONTEXT7_API_KEY,
      requiredMessage: null
    });

    await guard();
    await updateSkillEnvFile(envPath, {
      CONTEXT7_API_KEY: finalApiKey
    }, paths.agentsDir);

    log.step(`已写入 ${pathToLabel(envPath)}`);
  });
}

export {
  configureContext7Env,
  configureGrokSearchEnv,
  grokDefaults,
  readSkillEnvFile,
  updateSkillEnvFile
};
