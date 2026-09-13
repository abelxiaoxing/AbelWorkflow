import * as fs from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { backupIfNeeded, pathExists, pathTargetExists } from "../config/store.mjs";
import { containsPath, isWindows } from "../paths.mjs";
import { hashBytes } from "../utils.mjs";
import { ensureManagedContainerDirectories } from "./assets.mjs";

async function createManagedTargetState(targetPath, sourcePath, kind, mode, status) {
  let targetHash;
  if (kind === "file" && await pathTargetExists(targetPath)) {
    targetHash = hashBytes(await fs.readFile(targetPath));
  }
  return { targetPath, sourcePath, kind, mode, status, ...(targetHash ? { targetHash } : {}) };
}

async function createSymlink(targetPath, sourcePath, linkType) {
  await fs.symlink(sourcePath, targetPath, linkType);
}

function recordLinkResult(results, options, result) {
  results.push(result);
  options.onResult?.(result);
}

async function symlinkPointsTo(targetPath, sourcePath) {
  try {
    if (!(await fs.lstat(targetPath)).isSymbolicLink()) return false;
    const existing = await fs.readlink(targetPath);
    return resolve(dirname(targetPath), existing) === resolve(sourcePath);
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}

function previousStateOwnsSource(previousState, sourcePath, kind) {
  return Boolean(previousState)
    && resolve(previousState.sourcePath) === resolve(sourcePath)
    && previousState.kind === kind;
}

async function targetMatchesPreviousState(targetPath, previousState) {
  if (!previousState || !(await pathExists(targetPath))) return false;
  const targetStat = await fs.lstat(targetPath);
  if (previousState.mode === "symlink") {
    return targetStat.isSymbolicLink() && symlinkPointsTo(targetPath, previousState.sourcePath);
  }
  if (previousState.mode === "hardlink") {
    if (!targetStat.isFile()) return false;
    if (previousState.targetHash) {
      return hashBytes(await fs.readFile(targetPath)) === previousState.targetHash;
    }
    try {
      const sourceStat = await fs.stat(previousState.sourcePath);
      if (targetStat.dev === sourceStat.dev && targetStat.ino === sourceStat.ino) return true;
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
    return false;
  }
  if (previousState.mode === "copy") {
    if (previousState.kind !== "file" || !targetStat.isFile() || !previousState.targetHash) return false;
    return hashBytes(await fs.readFile(targetPath)) === previousState.targetHash;
  }
  return false;
}

async function ordinaryFileMatchesSource(targetPath, sourcePath, kind) {
  if (kind !== "file") return false;
  try {
    const targetStat = await fs.lstat(targetPath);
    if (!targetStat.isFile()) return false;
    const [targetContent, sourceContent] = await Promise.all([
      fs.readFile(targetPath),
      fs.readFile(sourcePath)
    ]);
    return targetContent.equals(sourceContent);
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}

async function moveReplaceableTarget(targetPath, options) {
  const targetStat = await fs.lstat(targetPath);
  if (targetStat.isDirectory() && !targetStat.isSymbolicLink()) return false;
  await options.beforeMutation?.();
  await backupIfNeeded(targetPath);
  return true;
}

async function removeRecordedTarget(targetPath, previousState, options = {}) {
  if (!(await pathExists(targetPath))) return { targetPath, status: "removed" };
  const matchesPrevious = await targetMatchesPreviousState(targetPath, previousState);
  if (matchesPrevious) {
    await options.beforeMutation?.();
    await fs.rm(targetPath, { recursive: true, force: true });
    return { targetPath, status: "removed" };
  }
  if (options.force && await moveReplaceableTarget(targetPath, options)) {
    return { targetPath, status: "removed" };
  }
  return { targetPath, status: "conflict" };
}

async function ensureManagedLink(targetPath, sourcePath, kind, previousLinkedTargets = {}, options = {}) {
  const force = options.force ?? false;
  if (!(await pathExists(dirname(targetPath)))) await options.beforeMutation?.();
  await fs.mkdir(dirname(targetPath), { recursive: true });
  const sourceExists = await pathTargetExists(sourcePath);
  const targetExists = await pathExists(targetPath);
  const previousState = previousLinkedTargets[targetPath];
  const wasPreviouslyManaged = previousStateOwnsSource(previousState, sourcePath, kind);

  if (targetExists && await symlinkPointsTo(targetPath, sourcePath)) {
    if (!sourceExists) {
      await options.beforeMutation?.();
      await fs.rm(targetPath, { recursive: true, force: true });
      return { targetPath, status: "removed" };
    }
    return createManagedTargetState(targetPath, sourcePath, kind, "symlink", "unchanged");
  }

  if (!sourceExists) {
    if (!targetExists) return { targetPath, status: "removed" };
    if (!wasPreviouslyManaged) return { targetPath, status: "skipped" };
    if (await targetMatchesPreviousState(targetPath, previousState)) {
      await options.beforeMutation?.();
      await fs.rm(targetPath, { recursive: true, force: true });
      return { targetPath, status: "removed" };
    }
    if (force && await moveReplaceableTarget(targetPath, options)) return { targetPath, status: "removed" };
    return { targetPath, status: "conflict" };
  }

  if (targetExists && !wasPreviouslyManaged && await ordinaryFileMatchesSource(targetPath, sourcePath, kind)) {
    return createManagedTargetState(targetPath, sourcePath, kind, "copy", "unchanged");
  }

  if (targetExists) {
    const matchesPrevious = wasPreviouslyManaged && await targetMatchesPreviousState(targetPath, previousState);
    if (matchesPrevious && await ordinaryFileMatchesSource(targetPath, sourcePath, kind)) {
      return createManagedTargetState(targetPath, sourcePath, kind, previousState.mode, "unchanged");
    }
    if ((!matchesPrevious && !force) || !(await moveReplaceableTarget(targetPath, options))) {
      return { targetPath, status: "conflict" };
    }
  }

  const linkType = isWindows() ? (kind === "dir" ? "junction" : "file") : kind;
  try {
    await options.beforeMutation?.();
    await createSymlink(targetPath, sourcePath, linkType);
    return createManagedTargetState(targetPath, sourcePath, kind, "symlink", "linked");
  } catch (error) {
    if (!shouldFallbackToManagedFile(error, kind)) throw error;
  }

  try {
    await fs.link(sourcePath, targetPath);
    return createManagedTargetState(targetPath, sourcePath, kind, "hardlink", "linked");
  } catch (error) {
    if (!shouldCopyManagedFile(error)) throw error;
  }

  await fs.cp(sourcePath, targetPath, { recursive: true, force: false, errorOnExist: true });
  return createManagedTargetState(targetPath, sourcePath, kind, "copy", "linked");
}

function shouldFallbackToManagedFile(error, kind) {
  return kind === "file" && isWindows() && ["EPERM", "EACCES"].includes(error?.code);
}

function shouldCopyManagedFile(error) {
  return ["EPERM", "EACCES", "EXDEV", "EINVAL", "UNKNOWN"].includes(error?.code);
}

async function pathIsDirectory(path) {
  try {
    return (await fs.stat(path)).isDirectory();
  } catch (error) {
    if (["ENOENT", "ELOOP"].includes(error?.code)) return false;
    throw error;
  }
}

async function pathIsFile(path) {
  try {
    return (await fs.stat(path)).isFile();
  } catch (error) {
    if (["ENOENT", "ELOOP"].includes(error?.code)) return false;
    throw error;
  }
}

async function ensureProviderRootDirectory(homeDir, segments, options = {}) {
  if (!(await pathExists(homeDir))) await options.beforeMutation?.();
  await fs.mkdir(homeDir, { recursive: true });
  let directory = homeDir;
  for (const segment of segments) {
    directory = join(directory, segment);
    let stat;
    try {
      stat = await fs.lstat(directory);
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
      try {
        await options.beforeMutation?.();
        await fs.mkdir(directory);
      } catch (mkdirError) {
        if (mkdirError?.code === "EEXIST") {
          const concurrentTarget = await fs.lstat(directory);
          if (!concurrentTarget.isSymbolicLink() && concurrentTarget.isDirectory()) continue;
          throw new Error(`Provider root conflict at ${directory}`, { cause: mkdirError });
        }
        throw mkdirError;
      }
      const createdTarget = await fs.lstat(directory);
      if (createdTarget.isSymbolicLink() || !createdTarget.isDirectory()) {
        throw new Error(`Provider root conflict at ${directory}`);
      }
      continue;
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error(`Provider root conflict at ${directory}`);
    }
  }
  return directory;
}

async function getPiExtensionNames(extensionsDir) {
  if (!(await pathIsDirectory(extensionsDir))) return [];
  const entries = await fs.readdir(extensionsDir, { withFileTypes: true });
  const names = await Promise.all(entries.map(async (entry) => {
    const entryPath = join(extensionsDir, entry.name);
    if (entry.isDirectory()) return await pathIsFile(join(entryPath, "index.ts")) ? entry.name : null;
    if (entry.isFile()) return entry.name.endsWith(".ts") ? entry.name : null;
    if (!entry.isSymbolicLink()) return null;
    if (entry.name.endsWith(".ts") && await pathIsFile(entryPath)) return entry.name;
    return await pathIsFile(join(entryPath, "index.ts")) ? entry.name : null;
  }));
  return names.filter(Boolean);
}

function isWithinManagedRoot(targetPath, managedSourceRoot, pathOps = { isAbsolute, relative, sep }) {
  return pathOps.relative(managedSourceRoot, targetPath) !== ""
    && containsPath(managedSourceRoot, targetPath, pathOps);
}

async function pruneManagedTargets(targetDir, managedSourceRoot, expectedNames, previousLinkedTargets, options = {}) {
  const resolvedTargetDir = resolve(targetDir);
  const expectedNameSet = new Set(expectedNames);
  const candidates = [];
  for (const [targetPath, previousState] of Object.entries(previousLinkedTargets)) {
    const resolvedTargetPath = resolve(targetPath);
    if (targetPath !== resolvedTargetPath || dirname(resolvedTargetPath) !== resolvedTargetDir) continue;
    if (!isWithinManagedRoot(resolve(previousState.sourcePath), resolve(managedSourceRoot))) continue;
    if (expectedNameSet.has(basename(resolvedTargetPath)) && await pathTargetExists(previousState.sourcePath)) continue;
    candidates.push([resolvedTargetPath, previousState]);
  }
  if (candidates.length > 0) await options.validateTargetDir?.(targetDir);
  const results = [];
  for (const [targetPath, previousState] of candidates) {
    recordLinkResult(results, options, await removeRecordedTarget(targetPath, previousState, options));
  }
  return results;
}

const cadenceOwnedSkills = new Set(["grok-search", "context7-auto-research"]);

function shouldLinkSkillToPi(skillName) {
  return skillName !== ".system"
    && !skillName.startsWith("abel-")
    && !cadenceOwnedSkills.has(skillName);
}

function managedSkillNames(managedFiles = {}) {
  const names = new Set();
  for (const relativePath of Object.keys(managedFiles)) {
    if (!relativePath.startsWith("skills/")) continue;
    const skillName = relativePath.slice("skills/".length).split("/")[0];
    if (shouldLinkSkillToPi(skillName)) names.add(skillName);
  }
  return names;
}

function selectedLinkedSkillNames({
  previousLinkedTargets = {},
  skillsRoot,
  managedFiles,
  extraName = null
} = {}) {
  const names = managedFiles ? managedSkillNames(managedFiles) : new Set();
  if (!managedFiles && skillsRoot) {
    const resolvedSkillsRoot = resolve(skillsRoot);
    for (const previousState of Object.values(previousLinkedTargets)) {
      if (!previousState || previousState.kind !== "dir") continue;
      const sourcePath = resolve(previousState.sourcePath);
      if (dirname(sourcePath) !== resolvedSkillsRoot) continue;
      const skillName = basename(sourcePath);
      if (shouldLinkSkillToPi(skillName)) names.add(skillName);
    }
  }
  if (extraName && shouldLinkSkillToPi(extraName)) names.add(extraName);
  return [...names];
}

async function linkSkillDirectories(baseDir, paths, previousLinkedTargets, options, skillNames) {
  const results = [];
  const skillsRoot = join(paths.agentsDir, "skills");
  results.push(...await pruneManagedTargets(
    join(baseDir, "skills"),
    skillsRoot,
    skillNames,
    previousLinkedTargets,
    options
  ));
  for (const skillName of skillNames) {
    recordLinkResult(results, options, await ensureManagedLink(
      join(baseDir, "skills", skillName),
      join(skillsRoot, skillName),
      "dir",
      previousLinkedTargets,
      options
    ));
  }
  return results;
}

async function linkPiSkill(paths, skillName, previousLinkedTargets = {}, options = {}) {
  if (!shouldLinkSkillToPi(skillName)) return [];
  const piAgentDir = await ensureProviderRootDirectory(paths.homeDir, [".pi", "agent"], options);
  await ensureManagedContainerDirectories([join(piAgentDir, "skills")], options);
  const skillsRoot = join(paths.agentsDir, "skills");
  return linkSkillDirectories(
    piAgentDir,
    paths,
    previousLinkedTargets,
    options,
    selectedLinkedSkillNames({
      previousLinkedTargets,
      skillsRoot,
      managedFiles: options.managedFiles,
      extraName: skillName
    })
  );
}

async function pruneProviderInstructions(baseDir, commandsName, paths, previousLinkedTargets, options) {
  const cleanupOptions = {
    ...options,
    validateTargetDir: (directory) => ensureManagedContainerDirectories([directory], options)
  };
  return [
    ...await pruneManagedTargets(baseDir, paths.agentsDir, [], previousLinkedTargets, cleanupOptions),
    ...await pruneManagedTargets(join(baseDir, commandsName), join(paths.agentsDir, "commands"), [], previousLinkedTargets, cleanupOptions)
  ];
}

async function pruneRetiredProviderLinks(paths, previousLinkedTargets = {}, options = {}) {
  const results = [];
  for (const targetDir of [
    join(paths.homeDir, ".claude"),
    join(paths.homeDir, ".claude", "commands"),
    join(paths.homeDir, ".claude", "skills"),
    join(paths.homeDir, ".codex"),
    join(paths.homeDir, ".codex", "prompts"),
    join(paths.homeDir, ".codex", "skills")
  ]) {
    results.push(...await pruneManagedTargets(
      targetDir,
      paths.agentsDir,
      [],
      previousLinkedTargets,
      options
    ));
  }
  return results;
}

async function linkPiExtensionsInDirectory(targetDir, extensionsRoot, previousLinkedTargets, options) {
  const extensionNames = await getPiExtensionNames(extensionsRoot);
  const results = await pruneManagedTargets(
    targetDir,
    extensionsRoot,
    extensionNames,
    previousLinkedTargets,
    options
  );
  for (const entryName of extensionNames) {
    const sourcePath = join(extensionsRoot, entryName);
    recordLinkResult(results, options, await ensureManagedLink(
      join(targetDir, entryName),
      sourcePath,
      await pathIsDirectory(sourcePath) ? "dir" : "file",
      previousLinkedTargets,
      options
    ));
  }
  return results;
}

async function linkPiExtensions(paths, previousLinkedTargets = {}, options = {}) {
  const piAgentDir = await ensureProviderRootDirectory(paths.homeDir, [".pi", "agent"], options);
  const targetDir = join(piAgentDir, "extensions");
  await ensureManagedContainerDirectories([targetDir], options);
  return linkPiExtensionsInDirectory(
    targetDir,
    join(paths.agentsDir, "extensions"),
    previousLinkedTargets,
    options
  );
}

async function linkPi(paths, previousLinkedTargets = {}, options = {}) {
  const piAgentDir = await ensureProviderRootDirectory(paths.homeDir, [".pi", "agent"], options);
  await ensureManagedContainerDirectories([
    join(piAgentDir, "extensions"),
    join(piAgentDir, "skills")
  ], options);
  const results = await pruneRetiredProviderLinks(paths, previousLinkedTargets, options);
  results.push(...await pruneProviderInstructions(piAgentDir, "prompts", paths, previousLinkedTargets, options));
  results.push(...await linkSkillDirectories(
    piAgentDir,
    paths,
    previousLinkedTargets,
    options,
    selectedLinkedSkillNames({
      previousLinkedTargets,
      skillsRoot: join(paths.agentsDir, "skills"),
      managedFiles: options.managedFiles
    })
  ));
  results.push(...await linkPiExtensionsInDirectory(
    join(piAgentDir, "extensions"),
    join(paths.agentsDir, "extensions"),
    previousLinkedTargets,
    options
  ));
  return results;
}

export {
  ensureManagedLink,
  ensureProviderRootDirectory,
  isWithinManagedRoot,
  linkPi,
  linkPiExtensions,
  linkPiSkill,
  pruneManagedTargets,
  shouldLinkSkillToPi
};
