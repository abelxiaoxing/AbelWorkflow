import * as fs from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import {
  backupIfNeeded,
  pathTargetExists,
  readJsonFileSafe,
  writeText
} from "../config/store.mjs";
import { hashBytes } from "../utils.mjs";
import { createInstallReport, readInstallMetadata } from "./state.mjs";

const ignoredSkillPathPatterns = [
  /(^|\/)\.env$/u,
  /(^|\/)\.skill-lock\.json$/u,
  /(^|\/)\.venv(\/|$)/u,
  /(^|\/)__pycache__(\/|$)/u,
  /(^|\/)node_modules(\/|$)/u,
  /(^|\/)tmp(\/|$)/u,
  /(^|\/)build(\/|$)/u
];

function normalizeRelativePath(path) {
  return path.replaceAll("\\", "/");
}

function validateManagedFilePath(candidate) {
  if (typeof candidate !== "string") {
    throw new Error(`Invalid managed file path: ${String(candidate)}`);
  }
  const normalized = normalizeRelativePath(candidate);
  const segments = normalized.split("/");
  if (!normalized
    || candidate !== normalized
    || normalized.startsWith("/")
    || /^[A-Za-z]:/u.test(normalized)
    || normalized.includes("\0")
    || segments.some((segment) => !segment || segment === "." || segment === "..")) {
    throw new Error(`Invalid managed file path: ${candidate}`);
  }
  return normalized;
}

async function resolveManagedFilePath(paths, candidate) {
  const normalized = validateManagedFilePath(candidate);
  const rootPath = resolve(paths.agentsDir);
  const targetPath = resolve(rootPath, normalized);
  if (normalizeRelativePath(relative(rootPath, targetPath)) !== normalized) {
    throw new Error(`Invalid managed file path: ${candidate}`);
  }
  let ancestorPath = rootPath;
  for (const segment of normalized.split("/").slice(0, -1)) {
    ancestorPath = join(ancestorPath, segment);
    try {
      if ((await fs.lstat(ancestorPath)).isSymbolicLink()) {
        throw new Error(`Invalid managed file path: ${candidate}`);
      }
    } catch (error) {
      if (error?.code === "ENOENT") break;
      throw error;
    }
  }
  return targetPath;
}

function mapGitignoreTemplate(relativePath) {
  return relativePath.replace(/(^|\/)gitignore\.template$/u, "$1.gitignore");
}

function selectedSkillNames(previousManagedFiles = {}, pathPrefix = null) {
  const names = new Set();
  if (typeof pathPrefix === "string" && pathPrefix.startsWith("skills/")) {
    const selected = pathPrefix.slice("skills/".length).split("/")[0];
    if (selected) names.add(selected);
  }
  for (const relativePath of Object.keys(previousManagedFiles)) {
    if (!relativePath.startsWith("skills/")) continue;
    const skillName = relativePath.slice("skills/".length).split("/")[0];
    if (skillName) names.add(skillName);
  }
  return names;
}

function shouldCopySkillPath(skillsRoot, sourcePath, selectedSkills) {
  const relativePath = normalizeRelativePath(relative(skillsRoot, sourcePath));
  if (!relativePath) return true;
  const skillName = relativePath.split("/")[0];
  if (selectedSkills && !selectedSkills.has(skillName)) return false;
  if (relativePath.startsWith("abel-")) return false;
  if (/(^|\/)dist(\/|$)/u.test(relativePath)) return false;
  return !ignoredSkillPathPatterns.some((pattern) => pattern.test(relativePath));
}

async function collectFiles(root, outputPrefix, { filter, mapTargetPath } = {}) {
  const assets = new Map();
  async function visit(directory) {
    const entries = await fs.readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      const sourcePath = join(directory, entry.name);
      if (filter && !filter(root, sourcePath)) continue;
      if (entry.isDirectory()) {
        await visit(sourcePath);
        continue;
      }
      if (!entry.isFile() && !entry.isSymbolicLink()) continue;
      const sourceRelativePath = normalizeRelativePath(relative(root, sourcePath));
      if (sourceRelativePath.endsWith(".skill-lock.json")) continue;
      const sourceContent = await fs.readFile(sourcePath);
      const sourceStat = await fs.stat(sourcePath);
      const targetRelativePath = normalizeRelativePath(join(
        outputPrefix,
        mapTargetPath ? mapTargetPath(sourceRelativePath) : sourceRelativePath
      ));
      assets.set(targetRelativePath, {
        content: sourceContent,
        hash: hashBytes(sourceContent),
        mode: sourceStat.mode & 0o777
      });
    }
  }
  await visit(root);
  return assets;
}

async function addAssetTree(manifest, root, outputPrefix, options = {}) {
  if (!(await pathTargetExists(root))) return;
  for (const [key, value] of await collectFiles(root, outputPrefix, options)) manifest.set(key, value);
}

async function collectManagedAssets(paths, { previousManagedFiles = {}, pathPrefix = null } = {}) {
  const manifest = new Map();
  for (const [sourcePath, targetPath] of [
    [join(paths.packageRoot, "README.md"), "README.md"],
    [join(paths.packageRoot, "lib/templates/gitignore.template"), ".gitignore"]
  ]) {
    if (!(await pathTargetExists(sourcePath))) throw new Error(`Missing managed asset: ${sourcePath}`);
    const content = await fs.readFile(sourcePath);
    manifest.set(targetPath, {
      content,
      hash: hashBytes(content),
      mode: (await fs.stat(sourcePath)).mode & 0o777
    });
  }

  const selectedSkills = selectedSkillNames(previousManagedFiles, pathPrefix);
  const skillsRoot = join(paths.packageRoot, "skills");
  await addAssetTree(manifest, skillsRoot, "skills", {
    filter: (root, sourcePath) => shouldCopySkillPath(root, sourcePath, selectedSkills),
    mapTargetPath: mapGitignoreTemplate
  });
  await addAssetTree(manifest, join(paths.packageRoot, "extensions"), "extensions");
  return manifest;
}

async function readManagedFiles(paths, metadata) {
  if (metadata.schemaVersion !== 2) return {};
  const managedFiles = { ...(metadata.managedFiles ?? {}) };
  for (const relativePath of Object.keys(managedFiles)) {
    await resolveManagedFilePath(paths, relativePath);
  }
  return managedFiles;
}

function recordConflict(report, relativePath) {
  report.conflicts.push(relativePath);
  report.preserved.push(relativePath);
}

async function readRegularTarget(targetPath) {
  try {
    const targetStat = await fs.lstat(targetPath);
    if (targetStat.isSymbolicLink()) {
      return {
        exists: true,
        regular: false,
        symbolicLink: true
      };
    }
    if (!targetStat.isFile()) return { exists: true, regular: false };
    const content = await fs.readFile(targetPath);
    return {
      exists: true,
      regular: true,
      hash: hashBytes(content),
      mode: targetStat.mode & 0o777
    };
  } catch (error) {
    if (error?.code === "ENOENT") return { exists: false, regular: false };
    throw error;
  }
}

async function applyManifestEntry(paths, relativePath, asset, previousHash, force, report, beforeMutation) {
  const targetPath = await resolveManagedFilePath(paths, relativePath);
  const current = await readRegularTarget(targetPath);
  if (!current.exists) {
    await beforeMutation();
    await writeText(targetPath, asset.content, { backupLimit: 3, mode: asset.mode });
    report.created.push(relativePath);
    return asset.hash;
  }
  if (!current.regular) {
    if (force && current.symbolicLink) {
      await beforeMutation();
      await backupIfNeeded(targetPath);
      await writeText(targetPath, asset.content, { backupLimit: 3, mode: asset.mode });
      report.updated.push(relativePath);
      return asset.hash;
    }
    recordConflict(report, relativePath);
    return previousHash;
  }
  if (current.hash === asset.hash) {
    if (process.platform !== "win32" && current.mode !== asset.mode) await beforeMutation();
    const result = await writeText(targetPath, asset.content, { backupLimit: 3, mode: asset.mode });
    report[result.status === "permission-repaired" ? "updated" : "unchanged"].push(relativePath);
    return asset.hash;
  }
  if (previousHash && current.hash === previousHash || force) {
    await beforeMutation();
    await writeText(targetPath, asset.content, { backupLimit: 3, mode: asset.mode });
    report.updated.push(relativePath);
    return asset.hash;
  }
  recordConflict(report, relativePath);
  return previousHash;
}

async function removeStaleManagedFile(paths, relativePath, previousHash, force, report, beforeMutation) {
  if (relativePath.endsWith(".skill-lock.json")) return;
  const targetPath = await resolveManagedFilePath(paths, relativePath);
  const current = await readRegularTarget(targetPath);
  if (!current.exists) return undefined;
  if (!current.regular) {
    recordConflict(report, relativePath);
    return undefined;
  }
  if (current.hash === previousHash) {
    await beforeMutation();
    await fs.rm(targetPath, { force: true });
    report.removed.push(relativePath);
    return undefined;
  }
  if (force) {
    await beforeMutation();
    await backupIfNeeded(targetPath);
    report.removed.push(relativePath);
    return undefined;
  }
  recordConflict(report, relativePath);
  return previousHash;
}

async function readPackageVersion(paths) {
  const packagePath = join(paths.packageRoot, "package.json");
  const packageData = await readJsonFileSafe(packagePath);
  if (typeof packageData.version !== "string" || !packageData.version) {
    throw new Error(`Missing package version in ${packagePath}`);
  }
  return packageData.version;
}

async function syncManagedFiles({
  paths,
  force = false,
  pathPrefix = null,
  beforeMutation = async () => {}
}) {
  const packageVersion = await readPackageVersion(paths);
  const previousMetadata = await readInstallMetadata(paths);
  const previousManagedFiles = await readManagedFiles(paths, previousMetadata);
  const manifest = await collectManagedAssets(paths, { previousManagedFiles, pathPrefix });
  const report = createInstallReport();
  const managedFiles = pathPrefix ? { ...previousManagedFiles } : {};

  for (const [relativePath] of manifest) {
    if (!pathPrefix || relativePath.startsWith(pathPrefix)) {
      await resolveManagedFilePath(paths, relativePath);
    }
  }
  for (const [relativePath, asset] of manifest) {
    if (pathPrefix && !relativePath.startsWith(pathPrefix)) continue;
    const managedHash = await applyManifestEntry(
      paths,
      relativePath,
      asset,
      previousManagedFiles[relativePath],
      force,
      report,
      beforeMutation
    );
    if (managedHash) managedFiles[relativePath] = managedHash;
    else delete managedFiles[relativePath];
  }
  for (const [relativePath, previousHash] of Object.entries(previousManagedFiles)) {
    if (pathPrefix && !relativePath.startsWith(pathPrefix)) continue;
    if (!manifest.has(relativePath)) {
      const managedHash = await removeStaleManagedFile(
        paths,
        relativePath,
        previousHash,
        force,
        report,
        beforeMutation
      );
      if (managedHash) managedFiles[relativePath] = managedHash;
      else delete managedFiles[relativePath];
    }
  }

  return {
    previousMetadata,
    packageVersion,
    managedFiles,
    report
  };
}

async function assertManagedContainerDirectory(targetPath) {
  try {
    const targetStat = await fs.lstat(targetPath);
    if (targetStat.isSymbolicLink() || !targetStat.isDirectory()) {
      throw new Error(`Managed container conflict at ${targetPath}`);
    }
    return true;
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
    return false;
  }
}

async function ensureManagedContainerDirectories(targetPaths, options = {}) {
  const existing = await Promise.all(targetPaths.map(assertManagedContainerDirectory));
  for (let index = 0; index < targetPaths.length; index += 1) {
    const targetPath = targetPaths[index];
    if (!existing[index]) await options.beforeMutation?.();
    await fs.mkdir(targetPath, { recursive: true });
    await assertManagedContainerDirectory(targetPath);
  }
}

export {
  ensureManagedContainerDirectories,
  readManagedFiles,
  readPackageVersion,
  syncManagedFiles
};
