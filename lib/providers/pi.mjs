import * as p from "@clack/prompts";
import {
  assertPlainObject,
  readJsonFileSafe,
  readJsoncFileSafe,
  withFileTransaction
} from "../config/store.mjs";
import { normalizeOpenAiBaseUrl } from "./url.mjs";
import { stripJsonComments } from "../config/jsonc.mjs";

const piProviderId = "abelworkflow";

function parsePiModelIds(value) {
  return [...new Set(String(value || "")
    .split(/[\n,]+/u)
    .map((item) => item.trim())
    .filter(Boolean))];
}

function getOpenAiUrlPathname(value) {
  try {
    return new URL(String(value || "").trim()).pathname.replace(/\/+$/u, "");
  } catch {
    return "";
  }
}

function inferPiApiFromBaseUrl(value) {
  const pathname = getOpenAiUrlPathname(value);
  if (pathname.endsWith("/v1/chat/completions")) return "openai-completions";
  if (pathname.endsWith("/v1/responses")) return "openai-responses";
  return null;
}

function getPiApiPromptOptions() {
  return [
    { value: "openai-completions", label: "OpenAI Chat Completions（推荐）" },
    { value: "openai-responses", label: "OpenAI Responses API" }
  ];
}

function resolveExistingPiApiConfig(modelsConfig = {}, settings = {}, auth = {}) {
  assertPlainObject(modelsConfig, "Pi models");
  assertPlainObject(settings, "Pi settings");
  assertPlainObject(auth, "Pi auth");
  const providers = modelsConfig.providers === undefined
    ? {}
    : assertPlainObject(modelsConfig.providers, "Pi models providers");
  const provider = providers[piProviderId];
  const target = provider === undefined ? {} : assertPlainObject(provider, `Pi provider ${piProviderId}`);
  const models = Array.isArray(target.models) ? target.models.filter((model) => model?.id) : [];
  const modelIds = models.map((model) => model.id);
  const savedModel = settings.defaultProvider === piProviderId
    && modelIds.includes(settings.defaultModel)
    ? settings.defaultModel
    : "";
  const credential = auth[piProviderId];
  const authApiKey = credential?.type === "api_key" && typeof credential.key === "string"
    ? credential.key
    : "";
  return {
    baseUrl: typeof target.baseUrl === "string" ? target.baseUrl : "",
    api: typeof target.api === "string" ? target.api : "",
    apiKey: authApiKey,
    modelIds,
    defaultModel: savedModel || modelIds[0] || ""
  };
}

function buildPiModelsConfig(modelsConfig = {}, { baseUrl, api, apiKey, modelIds }) {
  assertPlainObject(modelsConfig, "Pi models");
  const providers = modelsConfig.providers === undefined
    ? {}
    : assertPlainObject(modelsConfig.providers, "Pi models providers");
  const currentProvider = providers[piProviderId] === undefined
    ? {}
    : assertPlainObject(providers[piProviderId], `Pi provider ${piProviderId}`);
  const existingModels = new Map(
    (Array.isArray(currentProvider.models) ? currentProvider.models : [])
      .filter((model) => model?.id)
      .map((model) => [model.id, model])
  );
  const responses = api === "openai-responses";
  const provider = {
    baseUrl: normalizeOpenAiBaseUrl(baseUrl),
    api,
    ...(responses ? { apiKey } : {}),
    compat: { supportsDeveloperRole: false },
    models: modelIds.map((modelId) => {
      const name = existingModels.get(modelId)?.name;
      const model = {
        id: modelId,
        name: typeof name === "string" && name ? name : modelId,
        reasoning: true,
        input: ["text", "image"]
      };
      return responses ? {
        ...model,
        thinkingLevelMap: {
          off: null,
          minimal: "low",
          low: null,
          medium: null,
          high: null,
          xhigh: "xhigh",
          max: "max"
        },
        contextWindow: 262144,
        maxTokens: 131072
      } : {
        ...model,
        contextWindow: 262144,
        maxTokens: 64000
      };
    })
  };

  return {
    ...modelsConfig,
    providers: {
      ...providers,
      [piProviderId]: provider
    }
  };
}

function buildPiAuthConfig(auth = {}, apiKey) {
  assertPlainObject(auth, "Pi auth");
  const nextAuth = { ...auth };
  if (!apiKey) {
    delete nextAuth[piProviderId];
    return nextAuth;
  }
  const credential = auth[piProviderId] === undefined
    ? {}
    : assertPlainObject(auth[piProviderId], `Pi credential ${piProviderId}`);
  nextAuth[piProviderId] = { ...credential, type: "api_key", key: apiKey };
  return nextAuth;
}

function buildPiSettingsConfig(settings = {}, defaultModel) {
  assertPlainObject(settings, "Pi settings");
  return {
    ...settings,
    defaultProvider: piProviderId,
    defaultModel,
    defaultThinkingLevel: "xhigh"
  };
}

async function readExistingPiConfiguration(paths, operations = {}) {
  const readAuth = operations.readAuth ?? ((path) => readJsonFileSafe(path, {}, {
    safeRoot: paths.homeDir,
    sensitive: true
  }));
  const readModels = operations.readModels ?? ((path) => readJsoncFileSafe(path, {}, {
    safeRoot: paths.homeDir,
    sensitive: true
  }));
  const readSettings = operations.readSettings ?? ((path) => readJsonFileSafe(path, {}, {
    safeRoot: paths.homeDir
  }));
  const auth = await readAuth(paths.piAuthPath);
  const models = await readModels(paths.piModelsPath);
  const settings = await readSettings(paths.piSettingsPath);
  assertPlainObject(auth, "Pi auth");
  assertPlainObject(models, "Pi models");
  assertPlainObject(settings, "Pi settings");
  return { auth, models, settings };
}

function skipJsoncTrivia(content, index) {
  while (index < content.length) {
    if (/\s/u.test(content[index])) {
      index += 1;
    } else if (content.startsWith("//", index)) {
      index = content.indexOf("\n", index + 2);
      if (index === -1) return content.length;
    } else if (content.startsWith("/*", index)) {
      const end = content.indexOf("*/", index + 2);
      if (end === -1) throw new SyntaxError("Unterminated JSONC block comment");
      index = end + 2;
    } else {
      break;
    }
  }
  return index;
}

function parseJsoncStringNode(content, index) {
  const start = index;
  index += 1;
  while (index < content.length) {
    if (content[index] === "\\") index += 2;
    else if (content[index] === '"') {
      index += 1;
      return {
        end: index,
        start,
        type: "string",
        value: JSON.parse(content.slice(start, index))
      };
    } else index += 1;
  }
  throw new SyntaxError("Unterminated JSON string");
}

function parseJsoncNode(content, startIndex = 0) {
  let index = skipJsoncTrivia(content, startIndex);
  const start = index;
  if (content[index] === '"') return parseJsoncStringNode(content, index);
  if (content[index] === "{") {
    index += 1;
    const properties = [];
    while (true) {
      index = skipJsoncTrivia(content, index);
      if (content[index] === "}") {
        return { end: index + 1, properties, start, type: "object" };
      }
      const key = parseJsoncStringNode(content, index);
      index = skipJsoncTrivia(content, key.end);
      if (content[index] !== ":") throw new SyntaxError("Invalid JSONC object property");
      const value = parseJsoncNode(content, index + 1);
      index = skipJsoncTrivia(content, value.end);
      let comma = false;
      if (content[index] === ",") {
        comma = true;
        index += 1;
      }
      properties.push({ comma, key, value });
      if (!comma) {
        index = skipJsoncTrivia(content, index);
        if (content[index] !== "}") throw new SyntaxError("Invalid JSONC object");
      }
    }
  }
  if (content[index] === "[") {
    index += 1;
    while (true) {
      index = skipJsoncTrivia(content, index);
      if (content[index] === "]") return { end: index + 1, start, type: "array" };
      const value = parseJsoncNode(content, index);
      index = skipJsoncTrivia(content, value.end);
      if (content[index] === ",") index += 1;
      else if (content[index] !== "]") throw new SyntaxError("Invalid JSONC array");
    }
  }
  while (index < content.length
    && !/[\s,\]}]/u.test(content[index])
    && !content.startsWith("//", index)
    && !content.startsWith("/*", index)) {
    index += 1;
  }
  if (index === start) throw new SyntaxError("Invalid JSONC value");
  return { end: index, start, type: "scalar" };
}

function lineIndentAt(content, index) {
  const lineStart = content.lastIndexOf("\n", index - 1) + 1;
  return content.slice(lineStart, index).match(/^[ \t]*/u)?.[0] ?? "";
}

function formatJsoncValue(value, indent, lineEnding) {
  return JSON.stringify(value, null, 2).replace(/\n/gu, `${lineEnding}${indent}`);
}

function findJsoncProperty(objectNode, key) {
  return objectNode.properties.find((property) => property.key.value === key);
}

function findUniqueJsoncProperty(objectNode, key, label) {
  const matches = objectNode.properties.filter((property) => property.key.value === key);
  if (matches.length > 1) throw new SyntaxError(`Duplicate Pi ${label} key`);
  return matches[0];
}

function setJsoncObjectProperty(content, objectNode, key, value) {
  const existing = findJsoncProperty(objectNode, key);
  const lineEnding = content.includes("\r\n") ? "\r\n" : "\n";
  if (existing) {
    const indent = lineIndentAt(content, existing.key.start);
    return `${content.slice(0, existing.value.start)}${formatJsoncValue(value, indent, lineEnding)}${content.slice(existing.value.end)}`;
  }

  const close = objectNode.end - 1;
  let insertionPoint = close;
  while (insertionPoint > objectNode.start && /[ \t]/u.test(content[insertionPoint - 1])) insertionPoint -= 1;
  const objectIndent = lineIndentAt(content, objectNode.start);
  const childIndent = objectNode.properties.length
    ? lineIndentAt(content, objectNode.properties[0].key.start)
    : `${objectIndent}  `;
  const last = objectNode.properties.at(-1);
  const needsComma = last && !last.comma;
  const gapStart = last?.value.end ?? objectNode.start + 1;
  const gap = content.slice(gapStart, insertionPoint);
  const needsLineBreak = !gap.includes("\n") && !gap.includes("\r");
  const property = `${childIndent}${JSON.stringify(key)}: ${formatJsoncValue(value, childIndent, lineEnding)}${lineEnding}`;
  return `${content.slice(0, gapStart)}${needsComma ? "," : ""}${gap}${needsLineBreak ? lineEnding : ""}${property}${content.slice(insertionPoint)}`;
}

function updatePiModelsContent(content, provider) {
  const root = parseJsoncNode(content);
  if (root.type !== "object") throw new TypeError("Pi models must contain a JSON object");
  const providersProperty = findUniqueJsoncProperty(root, "providers", "providers");
  if (!providersProperty) {
    return setJsoncObjectProperty(content, root, "providers", { [piProviderId]: provider });
  }
  if (providersProperty.value.type !== "object") {
    throw new TypeError("Pi models providers must contain a JSON object");
  }
  findUniqueJsoncProperty(providersProperty.value, piProviderId, `providers.${piProviderId}`);
  return setJsoncObjectProperty(content, providersProperty.value, piProviderId, provider);
}

async function persistPiConfiguration(paths, intent, operations = {}) {
  return withFileTransaction([
    { path: paths.piAuthPath, safeRoot: paths.homeDir, sensitive: true },
    { path: paths.piModelsPath, safeRoot: paths.homeDir, sensitive: true },
    { path: paths.piSettingsPath, safeRoot: paths.homeDir }
  ], async (transaction) => {
    const auth = transaction.readJson(paths.piAuthPath, {});
    const models = transaction.readJson(paths.piModelsPath, {}, { jsonc: true });
    const settings = transaction.readJson(paths.piSettingsPath, {});
    assertPlainObject(auth, "Pi auth");
    assertPlainObject(models, "Pi models");
    assertPlainObject(settings, "Pi settings");
    const nextModels = buildPiModelsConfig(models, intent);
    const currentModelsContent = transaction.readText(paths.piModelsPath, "{}\n");
    const nextAuth = buildPiAuthConfig(auth, intent.apiKey);
    const nextSettings = buildPiSettingsConfig(settings, intent.defaultModel);
    const nextModelsContent = updatePiModelsContent(
      currentModelsContent,
      nextModels.providers[piProviderId]
    );
    const validatedModels = JSON.parse(stripJsonComments(nextModelsContent));
    assertPlainObject(validatedModels, "Pi models");

    await transaction.writeJson(paths.piAuthPath, nextAuth, {
      ...(operations.writeAuth ? { writer: operations.writeAuth } : {})
    });
    await transaction.writeText(
      paths.piModelsPath,
      nextModelsContent,
      { ...(operations.writeModels ? { writer: operations.writeModels } : {}) }
    );
    await transaction.writeJson(paths.piSettingsPath, nextSettings, {
      ...(operations.writeSettings ? { writer: operations.writeSettings } : {})
    });
  });
}

async function configurePiApi(paths, withExtensionsPresent, promptApi, runtime = {}) {
  if (typeof withExtensionsPresent !== "function") {
    throw new TypeError("Expected a Pi Extensions deployment function");
  }
  return withExtensionsPresent(paths, async (guard) => {
    await guard();
    const text = runtime.text ?? p.text;
    const {
      assertNotCancelled,
      passwordOrExisting,
      selectOrCancel
    } = promptApi;
    const { auth, models, settings } = await readExistingPiConfiguration(paths);
    const existing = resolveExistingPiApiConfig(models, settings, auth);
    const providerLabel = `Pi ${piProviderId}`;

    const baseUrlInput = await text({
      message: `${providerLabel} Base URL`,
      initialValue: existing.baseUrl || undefined,
      validate: (value) => {
        try {
          normalizeOpenAiBaseUrl(value);
        } catch (error) {
          return error.message;
        }
      }
    });
    assertNotCancelled(baseUrlInput);
    const inferredApi = inferPiApiFromBaseUrl(baseUrlInput);
    const baseUrl = normalizeOpenAiBaseUrl(baseUrlInput);

    const apiOptions = getPiApiPromptOptions();
    const initialApi = apiOptions.some((option) => option.value === existing.api)
      ? existing.api
      : undefined;
    const api = inferredApi || await selectOrCancel({
      message: `${providerLabel} API 类型`,
      options: apiOptions,
      ...(initialApi ? { initialValue: initialApi } : {})
    });
    const apiKey = await passwordOrExisting({
      message: `${providerLabel} API Key`,
      existingValue: existing.apiKey
    });

    const modelIdsText = await text({
      message: `${providerLabel} 模型 ID（多个用逗号分隔）`,
      initialValue: existing.modelIds.join(",") || undefined,
      validate: (value) => parsePiModelIds(value).length ? undefined : "至少需要一个模型 ID"
    });
    assertNotCancelled(modelIdsText);
    const modelIds = parsePiModelIds(modelIdsText);
    const defaultModel = await text({
      message: "Pi 默认模型",
      initialValue: modelIds.includes(existing.defaultModel) ? existing.defaultModel : modelIds[0],
      validate: (value) => modelIds.includes(String(value || "").trim())
        ? undefined
        : "默认模型必须在模型 ID 列表中"
    });
    assertNotCancelled(defaultModel);

    await guard();
    await persistPiConfiguration(paths, {
      apiKey,
      baseUrl,
      api,
      modelIds,
      defaultModel: String(defaultModel).trim()
    });
  });
}

export {
  buildPiAuthConfig,
  buildPiModelsConfig,
  buildPiSettingsConfig,
  configurePiApi,
  getPiApiPromptOptions,
  inferPiApiFromBaseUrl,
  normalizeOpenAiBaseUrl,
  parsePiModelIds,
  persistPiConfiguration,
  readExistingPiConfiguration,
  resolveExistingPiApiConfig
};
