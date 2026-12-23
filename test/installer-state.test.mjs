import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  buildInstallMetadata,
  readInstallMetadata,
  writeInstallMetadata
} from "../lib/installer/state.mjs";

test("install metadata roundtrips managed files and linked targets", async () => {
  const root = await mkdtemp(join(tmpdir(), "abelworkflow-installer-state-"));
  const paths = {
    agentsDir: root,
    installMetadataName: ".abelworkflow-install.json"
  };
  try {
    const metadata = buildInstallMetadata({
      packageVersion: "1.0.0",
      workflowInstalled: true,
      managedFiles: { "README.md": "c".repeat(64) },
      linkedTargets: {
        "/target": { sourcePath: "/source", kind: "file", mode: "symlink" }
      }
    });
    await writeInstallMetadata(paths, metadata);
    assert.deepEqual(await readInstallMetadata(paths), metadata);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("schema v2 metadata rebuild preserves Codex agent ownership when deployment is skipped", () => {
  const previousMetadata = {
    schemaVersion: 2,
    workflowInstalled: true,
    managedFiles: { "README.md": "c".repeat(64) },
    managedCodexAgentFiles: {
      "worker.toml": "a".repeat(64)
    },
    linkedTargets: {
      "/target": { sourcePath: "/source", kind: "file", mode: "symlink" }
    }
  };

  assert.deepEqual(buildInstallMetadata({ previousMetadata, packageVersion: "1.0.1" }), {
    schemaVersion: 2,
    packageVersion: "1.0.1",
    workflowInstalled: true,
    managedFiles: {},
    managedCodexAgentFiles: {
      "worker.toml": "a".repeat(64)
    },
    linkedTargets: {}
  });
});

test("published legacy metadata is read as unowned state", async () => {
  const root = await mkdtemp(join(tmpdir(), "abelworkflow-installer-state-"));
  const paths = {
    agentsDir: root,
    installMetadataName: ".abelworkflow-install.json"
  };
  try {
    for (const metadata of [
      {
        package: "abelworkflow",
        managedChildren: { commands: ["legacy.md"] },
        linkedTargets: { "/target": { sourcePath: "/source", kind: "file", mode: "copy" } }
      },
      {
        package: "abelworkflow",
        schemaVersion: 1,
        managedFiles: { "AGENTS.md": "c".repeat(64) }
      }
    ]) {
      await writeInstallMetadata(paths, metadata);
      assert.deepEqual(await readInstallMetadata(paths), {});
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("install metadata rejects non-current schemas", async () => {
  const root = await mkdtemp(join(tmpdir(), "abelworkflow-installer-state-"));
  const paths = {
    agentsDir: root,
    installMetadataName: ".abelworkflow-install.json"
  };
  try {
    for (const metadata of [
      { linkedTargets: { "/target": { sourcePath: "/source", kind: "file", mode: "copy" } } },
      { schemaVersion: 1, linkedTargets: {} }
    ]) {
      await writeInstallMetadata(paths, metadata);
      await assert.rejects(readInstallMetadata(paths), /Unsupported install metadata schema/u);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("install metadata rejects symlink and non-file targets", { skip: process.platform === "win32" }, async () => {
  const root = await mkdtemp(join(tmpdir(), "abelworkflow-installer-state-"));
  const outside = join(root, "outside.json");
  const paths = {
    agentsDir: join(root, "deploy"),
    installMetadataName: ".abelworkflow-install.json"
  };
  const metadataPath = join(paths.agentsDir, paths.installMetadataName);
  try {
    await mkdir(paths.agentsDir);
    await writeFile(outside, '{"outside":true}\n', "utf8");
    await symlink(outside, metadataPath, "file");
    await assert.rejects(readInstallMetadata(paths), /Unsafe config file/u);
    await assert.rejects(
      writeInstallMetadata(paths, buildInstallMetadata({ packageVersion: "1.0.0" })),
      /Unsafe config file/u
    );
    assert.equal(await readFile(outside, "utf8"), '{"outside":true}\n');

    await rm(metadataPath);
    await mkdir(metadataPath);
    await assert.rejects(readInstallMetadata(paths), /Unsafe config file/u);
    await assert.rejects(
      writeInstallMetadata(paths, buildInstallMetadata({ packageVersion: "1.0.0" })),
      /Unsafe config file/u
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
