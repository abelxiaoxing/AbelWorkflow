import { stat } from "node:fs/promises";
import { join } from "node:path";
import { createPaths } from "../paths.mjs";
import { readPackageVersion, syncManagedFiles } from "./assets.mjs";
import {
  linkPi,
  linkPiExtensions,
  linkPiSkill
} from "./links.mjs";
import { withDeploymentLock } from "./lock.mjs";
import {
  buildInstallMetadata,
  createInstallReport,
  mergeInstallReports,
  mergeLinkedTargets,
  readInstallMetadata,
  writeInstallMetadata
} from "./state.mjs";

function validatedPaths(paths) {
  if (!paths || typeof paths !== "object" || [
    paths.homeDir,
    paths.packageRoot,
    paths.agentsDir
  ].some((path) => typeof path !== "string")) {
    throw new TypeError("Expected a canonical Paths object");
  }
  return createPaths({
    homeDir: paths.homeDir,
    packageRoot: paths.packageRoot,
    agentsDir: paths.agentsDir
  });
}

function reportFromLinkResults(results) {
  const report = createInstallReport();
  for (const result of results) {
    if (result.status === "linked") report.linked.push(result.targetPath);
    else if (result.status === "unchanged") report.unchanged.push(result.targetPath);
    else if (result.status === "removed") report.removed.push(result.targetPath);
    else if (result.status === "conflict") {
      report.conflicts.push(result.targetPath);
      report.preserved.push(result.targetPath);
    } else if (result.status === "skipped") {
      report.preserved.push(result.targetPath);
    }
  }
  return report;
}

async function packageVersionFor(paths, previousMetadata) {
  if (previousMetadata.schemaVersion === 2
    && typeof previousMetadata.packageVersion === "string"
    && previousMetadata.packageVersion) {
    return previousMetadata.packageVersion;
  }
  return readPackageVersion(paths);
}

async function writeInstallState(paths, assetResult, linkedTargets, workflowInstalled, guard) {
  const metadata = buildInstallMetadata({
    previousMetadata: assetResult.previousMetadata,
    packageVersion: assetResult.packageVersion,
    workflowInstalled,
    managedFiles: assetResult.managedFiles,
    linkedTargets
  });
  await writeInstallMetadata(paths, metadata, { guard });
}

function onceAsync(operation) {
  let result;
  return () => {
    result ??= operation();
    return result;
  };
}

async function writeIncompleteInstallState(paths, previousMetadata, guard) {
  const packageVersion = await packageVersionFor(paths, previousMetadata);
  await writeInstallMetadata(paths, buildInstallMetadata({
    previousMetadata,
    packageVersion,
    workflowInstalled: false,
    managedFiles: previousMetadata.managedFiles ?? {},
    linkedTargets: previousMetadata.linkedTargets ?? {}
  }), { guard });
}

function validatedSkillName(skillName) {
  if (typeof skillName !== "string"
    || !skillName
    || skillName === "."
    || skillName === ".."
    || skillName.includes("/")
    || skillName.includes("\\")
    || skillName.includes("\0")) {
    throw new TypeError(`Invalid skill name: ${String(skillName)}`);
  }
  return skillName;
}

async function assertRequiredSkill(paths, skillName) {
  const skillPath = join(paths.packageRoot, "skills", skillName, "SKILL.md");
  try {
    if ((await stat(skillPath)).isFile()) return;
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  throw new Error(`Missing required skill: ${skillPath}`);
}

async function installWorkflowLocked(paths, options, guard) {
  await guard();
  const previousMetadata = await readInstallMetadata(paths);
  const previousLinkedTargets = previousMetadata.linkedTargets ?? {};
  const markIncomplete = onceAsync(() => writeIncompleteInstallState(paths, previousMetadata, guard));
  const beforeMutation = async () => {
    await guard();
    await markIncomplete();
  };
  let assetResult;
  try {
    assetResult = await syncManagedFiles({
      paths,
      force: options.force ?? false,
      beforeMutation
    });
  } catch (error) {
    await markIncomplete();
    throw error;
  }

  const linkResults = [];
  const linkOptions = {
    force: options.force ?? false,
    beforeMutation,
    onResult: (result) => linkResults.push(result)
  };
  try {
    await linkPi(paths, previousLinkedTargets, {
      ...linkOptions,
      managedFiles: assetResult.managedFiles
    });
  } catch (error) {
    await writeInstallState(
      paths,
      assetResult,
      mergeLinkedTargets(previousLinkedTargets, linkResults),
      false,
      guard
    );
    throw error;
  }
  const report = mergeInstallReports(assetResult.report, reportFromLinkResults(linkResults));
  await writeInstallState(
    paths,
    assetResult,
    mergeLinkedTargets(previousLinkedTargets, linkResults),
    report.conflicts.length === 0,
    guard
  );
  return report;
}

async function installWorkflow(options) {
  const paths = validatedPaths(options.paths);
  return withDeploymentLock(paths, (guard) => installWorkflowLocked(paths, options, guard));
}

async function ensureSkillPresentLocked(paths, validatedName, guard) {
  await guard();
  const previousMetadata = await readInstallMetadata(paths);
  const previousLinkedTargets = previousMetadata.linkedTargets ?? {};
  const markIncomplete = onceAsync(() => writeIncompleteInstallState(paths, previousMetadata, guard));
  const beforeMutation = async () => {
    await guard();
    await markIncomplete();
  };
  let assetResult;
  try {
    assetResult = await syncManagedFiles({
      paths,
      force: false,
      pathPrefix: `skills/${validatedName}/`,
      beforeMutation
    });
  } catch (error) {
    await markIncomplete();
    throw error;
  }
  const linkResults = [];
  try {
    await linkPiSkill(paths, validatedName, previousLinkedTargets, {
      force: false,
      beforeMutation,
      onResult: (result) => linkResults.push(result),
      managedFiles: assetResult.managedFiles
    });
  } catch (error) {
    await writeInstallState(
      paths,
      assetResult,
      mergeLinkedTargets(previousLinkedTargets, linkResults),
      false,
      guard
    );
    throw error;
  }
  const report = mergeInstallReports(assetResult.report, reportFromLinkResults(linkResults));
  await writeInstallState(
    paths,
    assetResult,
    mergeLinkedTargets(previousLinkedTargets, linkResults),
    previousMetadata.workflowInstalled === true
      && previousMetadata.packageVersion === assetResult.packageVersion
      && report.conflicts.length === 0,
    guard
  );
  return report;
}

async function ensureSkillPresent(inputPaths, skillName, continuation) {
  if (continuation !== undefined && typeof continuation !== "function") {
    throw new TypeError("Expected a skill continuation function");
  }
  const paths = validatedPaths(inputPaths);
  const validatedName = validatedSkillName(skillName);
  await assertRequiredSkill(paths, validatedName);
  return withDeploymentLock(paths, async (guard) => {
    const report = await ensureSkillPresentLocked(paths, validatedName, guard);
    return continuation ? continuation(report, guard) : report;
  });
}

async function ensurePiExtensionsPresentLocked(paths, guard) {
  await guard();
  const previousMetadata = await readInstallMetadata(paths);
  const previousLinkedTargets = previousMetadata.linkedTargets ?? {};
  const markIncomplete = onceAsync(() => writeIncompleteInstallState(paths, previousMetadata, guard));
  const beforeMutation = async () => {
    await guard();
    await markIncomplete();
  };
  let assetResult;
  try {
    assetResult = await syncManagedFiles({
      paths,
      force: false,
      pathPrefix: "extensions/",
      beforeMutation
    });
  } catch (error) {
    await markIncomplete();
    throw error;
  }

  const linkResults = [];
  try {
    await linkPiExtensions(paths, previousLinkedTargets, {
      force: false,
      beforeMutation,
      onResult: (result) => linkResults.push(result)
    });
  } catch (error) {
    await writeInstallState(
      paths,
      assetResult,
      mergeLinkedTargets(previousLinkedTargets, linkResults),
      false,
      guard
    );
    throw error;
  }

  const report = mergeInstallReports(assetResult.report, reportFromLinkResults(linkResults));
  await writeInstallState(
    paths,
    assetResult,
    mergeLinkedTargets(previousLinkedTargets, linkResults),
    previousMetadata.workflowInstalled === true
      && previousMetadata.packageVersion === assetResult.packageVersion
      && report.conflicts.length === 0,
    guard
  );
  return report;
}

async function ensurePiExtensionsPresent(inputPaths, continuation) {
  if (continuation !== undefined && typeof continuation !== "function") {
    throw new TypeError("Expected an Extensions continuation function");
  }
  const paths = validatedPaths(inputPaths);
  return withDeploymentLock(paths, async (guard) => {
    const report = await ensurePiExtensionsPresentLocked(paths, guard);
    return continuation ? continuation(report, guard) : report;
  });
}

export {
  ensurePiExtensionsPresent,
  ensureSkillPresent,
  installWorkflow,
  packageVersionFor
};
