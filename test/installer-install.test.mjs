import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  utimes,
  writeFile
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  ensurePiExtensionsLinked,
  ensureSkillPresent,
  installWorkflow,
  packageVersionFor
} from "../lib/installer/install.mjs";
import { readInstallMetadata } from "../lib/installer/state.mjs";

async function withFixture(run) {
  const root = await mkdtemp(join(tmpdir(), "abelworkflow-install-"));
  const homeDir = join(root, "home");
  const packageRoot = join(root, "source");
  const agentsDir = join(root, "deploy");
  const paths = {
    homeDir,
    packageRoot,
    agentsDir,
    workflowTemplateRoot: join(packageRoot, "lib", "templates", "workflow"),
    installMetadataName: ".abelworkflow-install.json",
    piAgentDir: join(homeDir, ".pi", "agent")
  };
  try {
    await writePackageFixture(packageRoot);
    await run({ root, paths });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function writeFixtureFile(root, relativePath, content) {
  const target = join(root, relativePath);
  await mkdir(join(target, ".."), { recursive: true });
  await writeFile(target, content, "utf8");
}

async function writePackageFixture(packageRoot, {
  version = "1.0.0",
  extensionContent = "export default {};\n",
  includeExtension = true
} = {}) {
  const workflowRoot = join(packageRoot, "lib", "templates", "workflow");
  await writeFixtureFile(packageRoot, "package.json", `${JSON.stringify({ version })}\n`);
  await writeFixtureFile(workflowRoot, "AGENTS.md", "policy=Use local codebase retrieval\n");
  await writeFixtureFile(workflowRoot, "commands/abel-init.md", "# init\n");
  await writeFixtureFile(workflowRoot, "gitignore.template", "tmp/\n");
  await writeFixtureFile(packageRoot, "README.md", "# AbelWorkflow\n");
  await writeFixtureFile(packageRoot, "skills/example/SKILL.md", "# Example\n");
  if (includeExtension) {
    await writeFixtureFile(packageRoot, "extensions/example/index.ts", extensionContent);
  }
}

function withPackageRoot(paths, packageRoot) {
  return {
    ...paths,
    packageRoot,
    workflowTemplateRoot: join(packageRoot, "lib", "templates", "workflow")
  };
}

test("package version lookup trusts only a valid schema v2 value", async () => {
  await withFixture(async ({ paths }) => {
    assert.equal(await packageVersionFor(paths, { packageVersion: "legacy-spoof" }), "1.0.0");
    assert.equal(await packageVersionFor(paths, {
      schemaVersion: 2,
      packageVersion: ""
    }), "1.0.0");
    assert.equal(await packageVersionFor(paths, {
      schemaVersion: 2,
      packageVersion: "0.9.0"
    }), "0.9.0");
  });
});

test("installWorkflow returns a complete report, writes metadata last, and repeats with zero changes", async () => {
  await withFixture(async ({ paths }) => {
    await writeFixtureFile(paths.agentsDir, ".skill-lock.json", "{\"user\":true}\n");
    const first = await installWorkflow({
      paths,
      relinkOnly: false,
      force: false
    });
    assert.ok(first.created.length > 0);
    assert.ok(first.linked.length > 0);
    assert.deepEqual(first.conflicts, []);
    const metadata = await readInstallMetadata(paths);
    assert.equal(metadata.schemaVersion, 2);
    assert.equal(metadata.packageVersion, "1.0.0");
    assert.equal(Object.hasOwn(metadata, "managedChildren"), false);
    assert.equal(await readFile(join(paths.agentsDir, ".skill-lock.json"), "utf8"), "{\"user\":true}\n");

    const metadataPath = join(paths.agentsDir, paths.installMetadataName);
    const fixedTime = new Date("2022-01-01T00:00:00.000Z");
    await utimes(metadataPath, fixedTime, fixedTime);
    const second = await installWorkflow({
      paths,
      relinkOnly: false,
      force: false
    });

    assert.deepEqual(second.created, []);
    assert.deepEqual(second.updated, []);
    assert.deepEqual(second.removed, []);
    assert.deepEqual(second.conflicts, []);
    assert.deepEqual(second.linked, []);
    assert.equal((await stat(metadataPath)).mtimeMs, fixedTime.getTime());
    assert.deepEqual(await readInstallMetadata(paths), metadata);
  });
});

test("installWorkflow redirects a managed Pi extension when packageRoot changes", async () => {
  await withFixture(async ({ paths, root }) => {
    await installWorkflow({ paths, relinkOnly: false, force: false });
    const nextRoot = join(root, "source-next");
    await writePackageFixture(nextRoot, {
      version: "2.0.0",
      extensionContent: "export default 'next';\n"
    });
    await rm(paths.packageRoot, { recursive: true, force: true });
    const nextPaths = withPackageRoot(paths, nextRoot);
    const target = join(paths.piAgentDir, "extensions/example");
    const nextSource = join(paths.agentsDir, "extensions/example");

    const result = await installWorkflow({ paths: nextPaths, relinkOnly: false, force: false });

    assert.equal(result.conflicts.includes(target), false);
    assert.equal(await realpath(target), await realpath(nextSource));
    assert.equal(await readFile(join(target, "index.ts"), "utf8"), "export default 'next';\n");
    const metadata = await readInstallMetadata(nextPaths);
    assert.equal(metadata.linkedTargets[target].sourcePath, nextSource);
  });
});

test("installWorkflow removes an owned Pi extension missing from the next packageRoot", async () => {
  await withFixture(async ({ paths, root }) => {
    await installWorkflow({ paths, relinkOnly: false, force: false });
    const nextRoot = join(root, "source-next");
    await writePackageFixture(nextRoot, { version: "2.0.0", includeExtension: false });
    await rm(paths.packageRoot, { recursive: true, force: true });
    const nextPaths = withPackageRoot(paths, nextRoot);
    const target = join(paths.piAgentDir, "extensions/example");

    const result = await installWorkflow({ paths: nextPaths, relinkOnly: false, force: false });

    assert.ok(result.removed.includes(target));
    await assert.rejects(stat(target), (error) => error.code === "ENOENT");
    const metadata = await readInstallMetadata(nextPaths);
    assert.equal(Object.hasOwn(metadata.linkedTargets, target), false);
  });
});

test("Pi extension reconciliation preserves a user-modified target across packageRoot changes", async () => {
  await withFixture(async ({ paths, root }) => {
    await installWorkflow({ paths, relinkOnly: false, force: false });
    const target = join(paths.piAgentDir, "extensions/example");
    await rm(target, { recursive: true, force: true });
    await writeFixtureFile(target, "index.ts", "user extension\n");
    const nextRoot = join(root, "source-next");
    await writePackageFixture(nextRoot, { version: "2.0.0" });
    const nextPaths = withPackageRoot(paths, nextRoot);

    const result = await installWorkflow({
      paths: nextPaths,
      relinkOnly: false,
      force: false
    });

    assert.ok(result.conflicts.includes(target));
    assert.equal(await readFile(join(target, "index.ts"), "utf8"), "user extension\n");
    const metadata = await readInstallMetadata(nextPaths);
    assert.equal(metadata.linkedTargets[target].sourcePath, join(paths.agentsDir, "extensions/example"));
  });
});

test("ensureSkillPresent syncs only the requested skill without links or other managed files", async () => {
  await withFixture(async ({ paths }) => {
    await writeFixtureFile(paths.agentsDir, "AGENTS.md", "existing policy\n");

    const result = await ensureSkillPresent(paths, "example");

    assert.equal(
      await readFile(join(paths.agentsDir, "skills/example/SKILL.md"), "utf8"),
      "# Example\n"
    );
    assert.deepEqual(result.created, ["skills/example/SKILL.md"]);
    assert.deepEqual(result.linked, []);
    assert.equal(await readFile(join(paths.agentsDir, "AGENTS.md"), "utf8"), "existing policy\n");
    await assert.rejects(
      stat(join(paths.agentsDir, "README.md")),
      (error) => error.code === "ENOENT"
    );
    await assert.rejects(
      stat(join(paths.agentsDir, "extensions/example/index.ts")),
      (error) => error.code === "ENOENT"
    );

    const metadata = await readInstallMetadata(paths);
    assert.deepEqual(Object.keys(metadata.managedFiles), ["skills/example/SKILL.md"]);
    assert.deepEqual(metadata.linkedTargets, {});
  });
});

test("ensureSkillPresent preserves metadata from a full install", async () => {
  await withFixture(async ({ paths }) => {
    await installWorkflow({ paths, relinkOnly: false, force: false });
    const installed = await readInstallMetadata(paths);

    const result = await ensureSkillPresent(paths, "example");

    assert.deepEqual(result.created, []);
    assert.deepEqual(result.updated, []);
    assert.deepEqual(result.linked, []);
    assert.ok(result.unchanged.includes("skills/example/SKILL.md"));
    assert.deepEqual(await readInstallMetadata(paths), installed);
  });
});

test("ensureSkillPresent removes stale files only within the requested skill", async () => {
  await withFixture(async ({ paths }) => {
    await installWorkflow({ paths, relinkOnly: false, force: false });
    await rm(join(paths.packageRoot, "skills/example/SKILL.md"));

    const result = await ensureSkillPresent(paths, "example");

    assert.deepEqual(result.removed, ["skills/example/SKILL.md"]);
    await assert.rejects(
      stat(join(paths.agentsDir, "skills/example/SKILL.md")),
      (error) => error.code === "ENOENT"
    );

    const metadata = await readInstallMetadata(paths);
    assert.equal(Object.hasOwn(metadata.managedFiles, "skills/example/SKILL.md"), false);
    assert.ok(Object.keys(metadata.managedFiles).length > 0);
  });
});

test("ensurePiExtensionsLinked links package extensions without workflow sync", async () => {
  await withFixture(async ({ paths }) => {
    const first = await ensurePiExtensionsLinked(paths);
    const second = await ensurePiExtensionsLinked(paths);

    assert.deepEqual(first.created, ["extensions/example/index.ts"]);
    assert.deepEqual(first.linked, [join(paths.piAgentDir, "extensions/example")]);
    assert.deepEqual(second.created, []);
    assert.deepEqual(second.updated, []);
    assert.deepEqual(second.unchanged, [
      "extensions/example/index.ts",
      join(paths.piAgentDir, "extensions/example")
    ]);

    for (const path of [
      join(paths.agentsDir, "AGENTS.md"),
      join(paths.agentsDir, "commands/abel-init.md"),
      join(paths.agentsDir, "skills/example/SKILL.md"),
      join(paths.piAgentDir, "AGENTS.md"),
      join(paths.piAgentDir, "prompts/abel-init.md"),
      join(paths.piAgentDir, "skills/example/SKILL.md")
    ]) {
      await assert.rejects(stat(path), (error) => error.code === "ENOENT");
    }

    const metadata = await readInstallMetadata(paths);
    assert.deepEqual(Object.keys(metadata.managedFiles), ["extensions/example/index.ts"]);
    assert.equal(metadata.workflowInstalled, undefined);
    assert.deepEqual(Object.keys(metadata.linkedTargets), [
      join(paths.piAgentDir, "extensions/example")
    ]);
    assert.equal(
      metadata.linkedTargets[join(paths.piAgentDir, "extensions/example")].sourcePath,
      join(paths.agentsDir, "extensions/example")
    );
  });
});

test("installed Pi extensions survive removal of packageRoot", async () => {
  await withFixture(async ({ paths }) => {
    await installWorkflow({ paths, relinkOnly: false, force: false });
    const target = join(paths.piAgentDir, "extensions/example/index.ts");

    await rm(paths.packageRoot, { recursive: true, force: true });

    assert.equal(await readFile(target, "utf8"), "export default {};\n");
    assert.equal(
      await realpath(join(paths.piAgentDir, "extensions/example")),
      await realpath(join(paths.agentsDir, "extensions/example"))
    );
  });
});

test("Pi extension-only setup does not satisfy the relink-only deployment precondition", async () => {
  await withFixture(async ({ paths }) => {
    await ensurePiExtensionsLinked(paths);

    await assert.rejects(installWorkflow({
      paths,
      relinkOnly: true,
      force: false
    }), /install first/u);
    assert.equal((await stat(join(paths.piAgentDir, "extensions/example"))).isDirectory(), true);
  });
});

test("ensureSkillPresent rejects the removed agentsDir string overload", async () => {
  await withFixture(async ({ paths }) => {
    await assert.rejects(
      ensureSkillPresent(paths.agentsDir, "example"),
      /Paths/u
    );
    await assert.rejects(stat(paths.agentsDir), (error) => error.code === "ENOENT");
  });
});

test("failed link phase never writes completion metadata", async () => {
  await withFixture(async ({ paths }) => {
    await writeFixtureFile(paths.homeDir, ".claude/commands", "blocking file\n");

    await assert.rejects(installWorkflow({
      paths,
      relinkOnly: false,
      force: true
    }), /conflict/u);

    await assert.rejects(
      readFile(join(paths.agentsDir, paths.installMetadataName)),
      (error) => error.code === "ENOENT"
    );
    assert.match(await readFile(join(paths.agentsDir, "AGENTS.md"), "utf8"), /Use local codebase retrieval/u);
  });
});

test("relink-only requires an existing deployment and does not create it", async () => {
  await withFixture(async ({ paths }) => {
    await assert.rejects(installWorkflow({
      paths,
      relinkOnly: true,
      force: false
    }), /install first/u);
    await assert.rejects(stat(paths.agentsDir), (error) => error.code === "ENOENT");
  });
});

test("relink-only accepts a current managed deployment", async () => {
  await withFixture(async ({ paths }) => {
    await installWorkflow({ paths, relinkOnly: false, force: false });

    const result = await installWorkflow({
      paths,
      relinkOnly: true,
      force: false
    });

    assert.deepEqual(result.conflicts, []);
    assert.ok(result.unchanged.includes(join(paths.homeDir, ".codex", "AGENTS.md")));
  });
});

test("relink-only accepts a complete deployment with a preserved AGENTS.md", async () => {
  await withFixture(async ({ paths }) => {
    const codexAgents = join(paths.homeDir, ".codex", "AGENTS.md");
    await writeFixtureFile(paths.agentsDir, "AGENTS.md", "custom policy\n");

    const installed = await installWorkflow({
      paths,
      relinkOnly: false,
      force: false
    });
    const metadata = await readInstallMetadata(paths);
    assert.ok(installed.conflicts.includes("AGENTS.md"));
    assert.equal(Object.hasOwn(metadata.managedFiles, "AGENTS.md"), false);
    assert.equal(metadata.workflowInstalled, true);
    await rm(codexAgents);

    const relinked = await installWorkflow({
      paths,
      relinkOnly: true,
      force: false
    });

    assert.ok(relinked.linked.includes(codexAgents));
    assert.equal(await readFile(codexAgents, "utf8"), "custom policy\n");
  });
});
