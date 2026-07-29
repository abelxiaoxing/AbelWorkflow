import * as fs from "node:fs/promises";
import { dirname } from "node:path";
import lockfile from "proper-lockfile";

async function readDeploymentRootIdentity(agentsDir) {
  try {
    const target = await fs.lstat(agentsDir);
    if (target.isSymbolicLink() || !target.isDirectory()) {
      throw new Error(`Deployment root conflict at ${agentsDir}`);
    }
    return {
      canonicalPath: await fs.realpath(agentsDir),
      dev: target.dev,
      ino: target.ino
    };
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

function sameIdentity(left, right) {
  return Boolean(left && right)
    && left.canonicalPath === right.canonicalPath
    && left.dev === right.dev
    && left.ino === right.ino;
}

async function assertDeploymentRootIdentity(agentsDir, expected) {
  let current;
  try {
    current = await readDeploymentRootIdentity(agentsDir);
  } catch (error) {
    throw new Error(`Deployment root changed at ${agentsDir}`, { cause: error });
  }
  if (!sameIdentity(current, expected)) {
    throw new Error(`Deployment root changed at ${agentsDir}`);
  }
}

async function withDeploymentLock(paths, operation, options = {}) {
  await fs.mkdir(dirname(paths.agentsDir), { recursive: true });
  const beforeWait = await readDeploymentRootIdentity(paths.agentsDir);
  const release = await lockfile.lock(paths.agentsDir, {
    realpath: false,
    lockfilePath: `${paths.agentsDir}.abelworkflow-operation.lock`,
    retries: options.retries ?? {
      retries: 100,
      factor: 1,
      minTimeout: 50,
      maxTimeout: 50,
      randomize: false
    }
  });
  try {
    let identity;
    try {
      identity = await readDeploymentRootIdentity(paths.agentsDir);
    } catch (error) {
      throw new Error(`Deployment root changed at ${paths.agentsDir}`, { cause: error });
    }
    if (beforeWait && !sameIdentity(identity, beforeWait)) {
      throw new Error(`Deployment root changed at ${paths.agentsDir}`);
    }
    if (!identity) {
      try {
        await fs.mkdir(paths.agentsDir);
      } catch (error) {
        if (error?.code !== "EEXIST") throw error;
      }
      identity = await readDeploymentRootIdentity(paths.agentsDir);
    }
    if (!identity) throw new Error(`Deployment root changed at ${paths.agentsDir}`);
    const guard = () => assertDeploymentRootIdentity(paths.agentsDir, identity);
    await guard();
    return await operation(guard);
  } finally {
    await release();
  }
}

export { withDeploymentLock };
