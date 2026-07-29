import { createPaths } from "../paths.mjs";
import { readManagedFiles, readPackageVersion, syncManagedFiles } from "./assets.mjs";
import {
  linkClaude,
  linkCodex,
  linkPi,
  linkPiExtensions
} from "./links.mjs";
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

async function writeInstallState(paths, assetResult, linkedTargets, workflowInstalled) {
  const metadata = buildInstallMetadata({
    previousMetadata: assetResult.previousMetadata,
    packageVersion: assetResult.packageVersion,
    workflowInstalled,
    managedFiles: assetResult.managedFiles,
    linkedTargets
  });
  await writeInstallMetadata(paths, metadata);
}

async function installWorkflow(options) {
  const paths = validatedPaths(options.paths);
  const previousMetadata = await readInstallMetadata(paths);
  const previousLinkedTargets = previousMetadata.linkedTargets ?? {};
  let assetResult;

  if (options.relinkOnly) {
    if (previousMetadata.schemaVersion !== 2 || previousMetadata.workflowInstalled !== true) {
      throw new Error(`${paths.agentsDir} has no complete workflow; remove --link-only or install first`);
    }
    const managedFiles = await readManagedFiles(paths, previousMetadata);
    assetResult = {
      previousMetadata,
      packageVersion: await packageVersionFor(paths, previousMetadata),
      managedFiles,
      report: createInstallReport()
    };
  } else {
    assetResult = await syncManagedFiles({
      paths,
      force: options.force ?? false
    });
  }

  const linkOptions = { force: options.force ?? false };
  const claudeResults = await linkClaude(paths, previousLinkedTargets, linkOptions);
  const codexResults = await linkCodex(paths, previousLinkedTargets, linkOptions);
  const piResults = await linkPi(paths, previousLinkedTargets, linkOptions);
  const linkResults = [...claudeResults, ...codexResults, ...piResults];
  await writeInstallState(
    paths,
    assetResult,
    mergeLinkedTargets(previousLinkedTargets, linkResults),
    true
  );
  return mergeInstallReports(assetResult.report, reportFromLinkResults(linkResults));
}

async function ensureSkillPresent(inputPaths, skillName) {
  const paths = validatedPaths(inputPaths);
  const previousMetadata = await readInstallMetadata(paths);
  const assetResult = await syncManagedFiles({
    paths,
    force: false,
    pathPrefix: `skills/${skillName}/`
  });
  await writeInstallState(paths, assetResult, previousMetadata.linkedTargets ?? {});
  return assetResult.report;
}

async function ensurePiExtensionsLinked(inputPaths) {
  const paths = validatedPaths(inputPaths);
  const assetResult = await syncManagedFiles({
    paths,
    force: false,
    pathPrefix: "extensions/"
  });
  const previousMetadata = assetResult.previousMetadata;
  const previousLinkedTargets = previousMetadata.linkedTargets ?? {};
  const piResults = await linkPiExtensions(paths, previousLinkedTargets, { force: false });
  await writeInstallState(paths, assetResult, mergeLinkedTargets(previousLinkedTargets, piResults));
  return mergeInstallReports(assetResult.report, reportFromLinkResults(piResults));
}

export {
  ensurePiExtensionsLinked,
  ensureSkillPresent,
  installWorkflow,
  packageVersionFor
};
