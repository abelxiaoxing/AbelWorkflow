import { lstat, mkdir, readFile, readdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import * as p from "@clack/prompts";
import {
  assertPlainObject,
  assertSafeFilePath,
  pathExists,
  readJsonFileSafe,
  withFileTransaction,
  writeText
} from "../config/store.mjs";
import {
  extractTopLevelTomlEntries,
  formatTomlKeySegment,
  mergeMissingTopLevelTomlEntries,
  parseToml,
  removeTomlSectionField,
  removeTopLevelTomlField,
  updateTomlSectionFields,
  updateTopLevelTomlField
} from "../config/toml.mjs";
import { maskSecret, pathToLabel } from "../paths.mjs";
import { hashBytes, isManagedCodexAgentFileEntry } from "../utils.mjs";
import { normalizeOpenAiBaseUrl } from "./url.mjs";

const CODEX_ENV_KEY = "OPENAI_API_KEY";
const CODEX_PROVIDER_ID = "abelworkflow";
const publishedCodexDeveloperInstructionHashes = new Set([
  "9a70e45a6f4a201f617b657207f32b61901ecc70071dfb4f9d905cc23a6f35a7",
  "81aa8aaf309ed374dbc2d8ae55ca793ad39a4befc75aba6cac32736da368e2fd"
]);
const obsoleteCodexTopLevelFields = [
  "disable_response_storage",
  "network_access",
  "supports_websockets",
  "requires_openai_auth"
];
const obsoleteCodexFeatureFields = [
  "js_repl",
  "responses_websockets",
  "responses_websockets_v2"
];

function assertTomlTable(value, name) {
  if (value === undefined) return {};
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${name} must be a TOML table`);
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== null && prototype !== Object.prototype) {
    throw new Error(`${name} must be a TOML table`);
  }
  return value;
}

function mergeCodexTemplateDefaults(content, templateContent) {
  const template = parseToml(templateContent);
  const current = parseToml(content);
  const templateEntries = extractTopLevelTomlEntries(templateContent);
  let nextContent = mergeMissingTopLevelTomlEntries(content, templateEntries);
  const currentInstructions = typeof current.developer_instructions === "string"
    ? current.developer_instructions
    : "";

  const instructionHash = hashBytes(currentInstructions);
  const usesLegacyDefaults = publishedCodexDeveloperInstructionHashes.has(instructionHash);
  if (usesLegacyDefaults
    || instructionHash === "c84017d17fa425175f6dd7df9766b5de74e289420f63fea87054e2f41822a8bc") {
    const legacyDefaults = {
      approvals_reviewer: "guardian_subagent",
      approval_policy: "on-request",
      sandbox_mode: "workspace-write",
      model: "gpt-5.5"
    };
    const replacementFields = new Set(["developer_instructions"]);
    for (const [field, value] of Object.entries(legacyDefaults)) {
      if (usesLegacyDefaults && current[field] === value) replacementFields.add(field);
    }
    for (const field of replacementFields) {
      nextContent = removeTopLevelTomlField(nextContent, field);
    }
    nextContent = mergeMissingTopLevelTomlEntries(
      nextContent,
      templateEntries.filter(({ field }) => replacementFields.has(field))
    );
  }

  for (const field of obsoleteCodexTopLevelFields) {
    nextContent = removeTopLevelTomlField(nextContent, field);
  }
  for (const field of obsoleteCodexFeatureFields) {
    nextContent = removeTomlSectionField(nextContent, "features", field);
  }

  for (const sectionName of ["agents", "features"]) {
    const templateSection = assertTomlTable(template[sectionName], `template ${sectionName}`);
    const currentSection = assertTomlTable(current[sectionName], sectionName);
    const missingValues = Object.fromEntries(
      Object.entries(templateSection).filter(([field]) => !Object.hasOwn(currentSection, field))
    );
    if (Object.keys(missingValues).length) {
      nextContent = updateTomlSectionFields(nextContent, sectionName, missingValues);
    }
  }
  return nextContent;
}

async function loadBundledCodexConfigTemplate(paths) {
  return readFile(paths.codexTemplateConfigPath, "utf8");
}

async function readCodexAgentTarget(path) {
  try {
    const targetStat = await lstat(path);
    return targetStat.isFile()
      ? { exists: true, content: await readFile(path) }
      : { exists: true, content: null };
  } catch (error) {
    if (error?.code === "ENOENT") return { exists: false, content: null };
    throw error;
  }
}

function assertCodexAgentDirectory(targetDir, targetStat, kind) {
  if (targetStat.isSymbolicLink() || !targetStat.isDirectory()) {
    throw new Error(`Codex agent ${kind} conflict at ${targetDir}`);
  }
}

async function ensureCodexAgentDirectory(targetDir, kind) {
  try {
    assertCodexAgentDirectory(targetDir, await lstat(targetDir), kind);
    return;
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }

  try {
    await mkdir(targetDir);
  } catch (error) {
    if (error?.code === "EEXIST" || error?.code === "ENOTDIR") {
      throw new Error(`Codex agent ${kind} conflict at ${targetDir}`, { cause: error });
    }
    throw error;
  }
  assertCodexAgentDirectory(targetDir, await lstat(targetDir), kind);
}

async function ensureCodexAgentContainer(homeDir) {
  await mkdir(homeDir, { recursive: true });
  const codexDir = join(homeDir, ".codex");
  await ensureCodexAgentDirectory(codexDir, "ancestor");
  const targetDir = join(codexDir, "agents");
  await ensureCodexAgentDirectory(targetDir, "container");
  return targetDir;
}

async function deployBundledCodexAgents(paths, previousManagedFiles = {}) {
  const targetDir = await ensureCodexAgentContainer(paths.homeDir);
  const entries = (await readdir(paths.codexTemplateAgentsPath, { withFileTypes: true }))
    .filter((entry) => entry.isFile() && entry.name.endsWith(".toml"))
    .map((entry) => entry.name)
    .sort((left, right) => left.localeCompare(right));

  const result = {
    managedFiles: {},
    created: [],
    updated: [],
    unchanged: [],
    conflicts: []
  };
  for (const name of entries) {
    const source = join(paths.codexTemplateAgentsPath, name);
    const target = join(targetDir, name);
    const sourceContent = await readFile(source);
    const sourceHash = hashBytes(sourceContent);
    const current = await readCodexAgentTarget(target);
    const currentHash = current.content ? hashBytes(current.content) : "";

    if (!current.exists) {
      await writeText(target, sourceContent, { backupLimit: 0 });
      result.created.push(target);
    } else if (currentHash === sourceHash) {
      result.unchanged.push(target);
    } else if (current.content && previousManagedFiles?.[name] === currentHash) {
      await writeText(target, sourceContent, { backupLimit: 0 });
      result.updated.push(target);
    } else {
      result.conflicts.push(target);
      if (isManagedCodexAgentFileEntry(name, previousManagedFiles?.[name])) {
        result.managedFiles[name] = previousManagedFiles[name];
      }
      continue;
    }
    result.managedFiles[name] = sourceHash;
  }

  const bundledNames = new Set(entries);
  const previousEntries = previousManagedFiles
    && typeof previousManagedFiles === "object"
    && !Array.isArray(previousManagedFiles)
    ? Object.entries(previousManagedFiles).sort(([left], [right]) => left.localeCompare(right))
    : [];
  for (const [name, previousHash] of previousEntries) {
    if (bundledNames.has(name) || !isManagedCodexAgentFileEntry(name, previousHash)) continue;
    const target = join(targetDir, name);
    const current = await readCodexAgentTarget(target);
    if (!current.exists) continue;
    if (current.content && hashBytes(current.content) === previousHash) {
      await unlink(target);
      continue;
    }
    result.managedFiles[name] = previousHash;
    result.conflicts.push(target);
  }
  return result;
}

function assertCodexAuthKeyAvailable(auth, envKey) {
  if (
    auth
    && typeof auth === "object"
    && !Array.isArray(auth)
    && Object.hasOwn(auth, envKey)
    && typeof auth[envKey] !== "string"
  ) {
    throw new Error(`Environment key ${envKey} conflicts with structured Codex auth state`);
  }
}

function resolveExistingCodexApiConfig(content, auth = {}) {
  const config = parseToml(content);
  assertPlainObject(auth, "Codex auth");
  const providers = assertTomlTable(config.model_providers, "model_providers");
  const provider = assertTomlTable(
    providers[CODEX_PROVIDER_ID],
    `model_providers.${CODEX_PROVIDER_ID}`
  );
  const envKey = CODEX_ENV_KEY;
  assertCodexAuthKeyAvailable(auth, envKey);
  const apiKey = typeof auth[envKey] === "string" ? auth[envKey] : "";

  return {
    providerId: CODEX_PROVIDER_ID,
    providerName: typeof provider.name === "string" && provider.name ? provider.name : CODEX_PROVIDER_ID,
    baseUrl: typeof provider.base_url === "string" && provider.base_url
      ? provider.base_url
      : "https://api.openai.com/v1",
    envKey,
    apiKey
  };
}

async function getExistingCodexApiConfig(paths) {
  await assertSafeFilePath(paths.codexConfigPath, paths.homeDir);
  const content = await pathExists(paths.codexConfigPath) ? await readFile(paths.codexConfigPath, "utf8") : "";
  const auth = await readJsonFileSafe(paths.codexAuthPath, {}, {
    safeRoot: paths.homeDir,
    sensitive: true
  });
  return resolveExistingCodexApiConfig(content, auth);
}

async function persistCodexConfiguration(paths, intent, operations = {}) {
  const templateContent = await loadBundledCodexConfigTemplate(paths);
  return withFileTransaction([
    { path: paths.codexConfigPath, safeRoot: paths.homeDir },
    { path: paths.codexAuthPath, safeRoot: paths.homeDir, sensitive: true }
  ], async (transaction) => {
    const currentContent = transaction.readText(paths.codexConfigPath);
    const currentAuth = transaction.readJson(paths.codexAuthPath, {});
    assertPlainObject(currentAuth, "Codex auth");
    const current = resolveExistingCodexApiConfig(currentContent, currentAuth);
    const content = buildCodexConfigContent(currentContent, {
      templateContent,
      providerName: current.providerName,
      baseUrl: intent.baseUrl
    });
    const auth = mergeCodexAuthData(currentAuth, intent.apiKey);
    await transaction.writeText(paths.codexConfigPath, content, {
      ...(operations.writeConfig ? { writer: operations.writeConfig } : {})
    });
    await transaction.writeJson(paths.codexAuthPath, auth, {
      ...(operations.writeAuth ? { writer: operations.writeAuth } : {})
    });
  });
}

async function configureCodexApi(paths, promptApi, ownership = {}, runtime = {}) {
  const text = runtime.text ?? p.text;
  const log = runtime.log ?? p.log;
  const {
    assertNotCancelled,
    confirmOrCancel,
    passwordOrExisting
  } = promptApi;
  const existing = await getExistingCodexApiConfig(paths);
  const baseUrlInput = await text({
    message: "Codex Base URL",
    initialValue: existing.baseUrl,
    validate: (value) => {
      try {
        normalizeOpenAiBaseUrl(value);
      } catch (error) {
        return error.message;
      }
    }
  });
  assertNotCancelled(baseUrlInput);
  const baseUrl = normalizeOpenAiBaseUrl(baseUrlInput);

  const finalApiKey = await passwordOrExisting({
    message: "Codex 第三方 API Key",
    existingValue: existing.apiKey
  });

  const shouldDeploySubagents = await confirmOrCancel({ message: "是否部署 Codex subagents 配置？", initialValue: true });
  let managedCodexAgentFiles = { ...(ownership.managedCodexAgentFiles ?? {}) };

  await ownership.guard?.();
  await persistCodexConfiguration(paths, { baseUrl, apiKey: finalApiKey });

  log.step(`已更新 ${pathToLabel(paths.codexConfigPath, paths.homeDir)} (${CODEX_PROVIDER_ID})`);
  log.step(`已更新 ${pathToLabel(paths.codexAuthPath, paths.homeDir)} (${maskSecret(finalApiKey)})`);
  if (String(baseUrl).startsWith("https://") && !process.env.CODEX_CA_CERTIFICATE && !process.env.SSL_CERT_FILE) {
    log.message("自签名证书需在启动 Codex 前设置 CODEX_CA_CERTIFICATE=/absolute/path/relay-ca.pem。");
  }
  if (shouldDeploySubagents) {
    await ownership.guard?.();
    const deployment = await deployBundledCodexAgents(paths, managedCodexAgentFiles);
    managedCodexAgentFiles = deployment.managedFiles;
    log.step(`Codex subagents 同步完成：新增 ${deployment.created.length}，更新 ${deployment.updated.length}，未变 ${deployment.unchanged.length}`);
    if (deployment.conflicts.length) {
      log.warn([
        `检测到 ${deployment.conflicts.length} 个 Codex subagent 冲突，已保留原文件：`,
        ...deployment.conflicts.map((path) => `- ${pathToLabel(path, paths.homeDir)}`)
      ].join("\n"));
    }
  } else {
    log.message("已跳过 Codex subagents 部署。");
  }
  return {
    managedCodexAgentFiles
  };
}

function buildCodexConfigContent(currentContent, {
  templateContent = "",
  providerName,
  baseUrl
}) {
  const config = parseToml(currentContent);
  const providers = assertTomlTable(config.model_providers, "model_providers");
  const provider = assertTomlTable(
    providers[CODEX_PROVIDER_ID],
    `model_providers.${CODEX_PROVIDER_ID}`
  );
  const providerSection = `model_providers.${formatTomlKeySegment(CODEX_PROVIDER_ID)}`;
  let content = currentContent.trim()
    ? mergeCodexTemplateDefaults(currentContent, templateContent)
    : templateContent;
  content = updateTopLevelTomlField(content, "model_provider", CODEX_PROVIDER_ID);
  content = removeTopLevelTomlField(content, "preferred_auth_method");
  content = removeTopLevelTomlField(content, "temp_env_key");
  for (const field of ["env_key", "temp_env_key"]) {
    content = removeTomlSectionField(content, providerSection, field);
  }
  content = updateTomlSectionFields(content, providerSection, {
    name: providerName || CODEX_PROVIDER_ID,
    base_url: normalizeOpenAiBaseUrl(baseUrl),
    wire_api: "responses",
    requires_openai_auth: true,
    supports_websockets: true
  });
  parseToml(content);
  return content;
}

function mergeCodexAuthData(auth, apiKey) {
  assertPlainObject(auth, "Codex auth");
  assertCodexAuthKeyAvailable(auth, CODEX_ENV_KEY);
  if (apiKey) {
    return {
      auth_mode: "apikey",
      [CODEX_ENV_KEY]: apiKey
    };
  }

  const nextAuth = { ...auth };
  delete nextAuth[CODEX_ENV_KEY];
  if (nextAuth.auth_mode === "apikey") delete nextAuth.auth_mode;
  return nextAuth;
}

export {
  buildCodexConfigContent,
  configureCodexApi,
  deployBundledCodexAgents,
  mergeCodexAuthData,
  mergeCodexTemplateDefaults,
  persistCodexConfiguration,
  resolveExistingCodexApiConfig
};
