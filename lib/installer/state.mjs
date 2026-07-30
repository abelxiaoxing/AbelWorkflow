import { join } from "node:path";
import { readJsonFileSafe, writeJson } from "../config/store.mjs";
import { isManagedCodexAgentFileEntry } from "../utils.mjs";

function metadataPathFor(paths) {
  return join(paths.agentsDir, paths.installMetadataName);
}

function sortObject(value = {}) {
  return Object.fromEntries(Object.entries(value).sort(([left], [right]) => left.localeCompare(right)));
}

function isMetadataV2(previousMetadata) {
  return previousMetadata?.schemaVersion === 2;
}

function isPublishedLegacyMetadata(previousMetadata) {
  return previousMetadata?.package === "abelworkflow"
    && (previousMetadata.schemaVersion === undefined || previousMetadata.schemaVersion === 1);
}

function objectField(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function normalizeManagedCodexAgentFiles(value = {}) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return sortObject(Object.fromEntries(Object.entries(value).filter(([name, hash]) => (
    isManagedCodexAgentFileEntry(name, hash)
  ))));
}

function getPreviousManagedCodexAgentFiles(previousMetadata = {}) {
  if (!isMetadataV2(previousMetadata)) return {};
  return normalizeManagedCodexAgentFiles(previousMetadata.managedCodexAgentFiles);
}

async function readInstallMetadata(paths) {
  const metadata = await readJsonFileSafe(metadataPathFor(paths), {}, { safeRoot: paths.agentsDir });
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
    throw new TypeError(`Install metadata in ${metadataPathFor(paths)} must contain a JSON object`);
  }
  if (Object.keys(metadata).length > 0 && !isMetadataV2(metadata)) {
    if (isPublishedLegacyMetadata(metadata)) return {};
    throw new Error(`Unsupported install metadata schema in ${metadataPathFor(paths)}`);
  }
  return metadata;
}

async function writeInstallMetadata(paths, metadata, options = {}) {
  await options.guard?.();
  return writeJson(metadataPathFor(paths), metadata, {
    backupLimit: 0,
    safeRoot: paths.agentsDir
  });
}

function buildInstallMetadata({
  previousMetadata = {},
  packageVersion,
  workflowInstalled = isMetadataV2(previousMetadata)
    && previousMetadata.workflowInstalled === true,
  managedFiles = {},
  managedCodexAgentFiles = getPreviousManagedCodexAgentFiles(previousMetadata),
  linkedTargets = {}
}) {
  return {
    schemaVersion: 2,
    packageVersion,
    ...(workflowInstalled ? { workflowInstalled: true } : {}),
    managedFiles: sortObject(managedFiles),
    managedCodexAgentFiles: normalizeManagedCodexAgentFiles(managedCodexAgentFiles),
    linkedTargets: sortObject(linkedTargets)
  };
}

function finalizeProviderInstallMetadata({
  previousMetadata = {},
  packageVersion,
  overrides = {}
}) {
  const isV2 = isMetadataV2(previousMetadata);
  return buildInstallMetadata({
    previousMetadata: isV2 ? previousMetadata : {},
    packageVersion: isV2
      && typeof previousMetadata.packageVersion === "string"
      && previousMetadata.packageVersion
      ? previousMetadata.packageVersion
      : packageVersion,
    managedFiles: isV2 ? objectField(previousMetadata.managedFiles) : {},
    managedCodexAgentFiles: overrides.managedCodexAgentFiles
      ?? getPreviousManagedCodexAgentFiles(previousMetadata),
    linkedTargets: isV2 ? objectField(previousMetadata.linkedTargets) : {}
  });
}

function mergeLinkedTargets(previousLinkedTargets = {}, results = []) {
  const nextLinkedTargets = { ...previousLinkedTargets };
  for (const result of results) {
    if (result.sourcePath) {
      nextLinkedTargets[result.targetPath] = {
        sourcePath: result.sourcePath,
        kind: result.kind,
        mode: result.mode,
        ...(result.targetHash ? { targetHash: result.targetHash } : {})
      };
    } else if (result.status === "removed") {
      delete nextLinkedTargets[result.targetPath];
    }
  }
  return sortObject(nextLinkedTargets);
}

function createInstallReport() {
  return {
    created: [],
    updated: [],
    unchanged: [],
    preserved: [],
    conflicts: [],
    removed: [],
    linked: []
  };
}

function mergeInstallReports(...reports) {
  const merged = createInstallReport();
  for (const report of reports) {
    for (const key of Object.keys(merged)) merged[key].push(...(report?.[key] ?? []));
  }
  return merged;
}

export {
  buildInstallMetadata,
  createInstallReport,
  finalizeProviderInstallMetadata,
  getPreviousManagedCodexAgentFiles,
  mergeInstallReports,
  mergeLinkedTargets,
  readInstallMetadata,
  writeInstallMetadata
};
