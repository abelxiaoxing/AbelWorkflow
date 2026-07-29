import assert from "node:assert/strict";
import { mkdir, mkdtemp, rename, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import lockfile from "proper-lockfile";
import { withDeploymentLock } from "../lib/installer/lock.mjs";

test("deployment lock rejects a root replaced while waiting", {
  skip: process.platform === "win32"
}, async () => {
  const root = await mkdtemp(join(tmpdir(), "abelworkflow-lock-"));
  const agentsDir = join(root, "deploy");
  const movedDir = join(root, "moved");
  const outside = join(root, "outside");
  const lockfilePath = `${agentsDir}.abelworkflow-operation.lock`;
  await mkdir(agentsDir);
  await mkdir(outside);
  const release = await lockfile.lock(agentsDir, { realpath: false, lockfilePath });
  let operationRan = false;
  try {
    const pending = withDeploymentLock({ agentsDir }, async () => {
      operationRan = true;
    }, {
      retries: { retries: 100, factor: 1, minTimeout: 10, maxTimeout: 10 }
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    await rename(agentsDir, movedDir);
    await symlink(outside, agentsDir, "dir");
    await release();

    await assert.rejects(pending, /Deployment root changed/u);
    assert.equal(operationRan, false);
  } finally {
    await release().catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
});
