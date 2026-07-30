import assert from "node:assert/strict";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  stat,
  symlink,
  utimes,
  writeFile
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  ensurePiExtensionsPresent,
  ensureSkillPresent,
  installWorkflow,
  packageVersionFor
} from "../lib/installer/install.mjs";
import { readInstallMetadata, writeInstallMetadata } from "../lib/installer/state.mjs";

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
  version = "1.0.0"
} = {}) {
  const workflowRoot = join(packageRoot, "lib", "templates", "workflow");
  await writeFixtureFile(packageRoot, "package.json", `${JSON.stringify({ version })}\n`);
  await writeFixtureFile(workflowRoot, "AGENTS.md", "policy=Use local codebase retrieval\n");
  await writeFixtureFile(workflowRoot, "commands/abel-init.md", "# init\n");
  await writeFixtureFile(workflowRoot, "gitignore.template", "tmp/\n");
  await writeFixtureFile(packageRoot, "README.md", "# AbelWorkflow\n");
  await writeFixtureFile(packageRoot, "skills/example/SKILL.md", "# Example\n");
  await writeFixtureFile(packageRoot, "extensions/gpt-responses-compat.ts", "export default {};\n");
  await writeFixtureFile(packageRoot, "extensions/k2think-compat.ts", "export default {};\n");
}

test("package version lookup trusts only a valid schema v2 value", async () => {
  await withFixture(async ({ paths }) => {
    assert.equal(await packageVersionFor(paths, { packageVersion: "unversioned-spoof" }), "1.0.0");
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

test("installWorkflow deploys and links managed Pi extensions", async () => {
  await withFixture(async ({ paths }) => {
    const report = await installWorkflow({ paths, force: false });
    const extensionTargets = ["gpt-responses-compat.ts", "k2think-compat.ts"]
      .map((name) => join(paths.piAgentDir, "extensions", name));

    assert.deepEqual(report.created.filter((path) => path.startsWith("extensions/")), [
      "extensions/gpt-responses-compat.ts",
      "extensions/k2think-compat.ts"
    ]);
    for (const extensionTarget of extensionTargets) {
      assert.ok(report.linked.includes(extensionTarget));
      assert.equal(await readFile(extensionTarget, "utf8"), "export default {};\n");
    }
  });
});

test("ensurePiExtensionsPresent deploys only Extensions and keeps its guard live", async () => {
  await withFixture(async ({ paths }) => {
    let guarded = false;
    const report = await ensurePiExtensionsPresent(paths, async (currentReport, guard) => {
      await guard();
      guarded = true;
      return currentReport;
    });

    assert.equal(guarded, true);
    assert.deepEqual(report.created, [
      "extensions/gpt-responses-compat.ts",
      "extensions/k2think-compat.ts"
    ]);
    assert.deepEqual(report.linked, [
      join(paths.piAgentDir, "extensions/gpt-responses-compat.ts"),
      join(paths.piAgentDir, "extensions/k2think-compat.ts")
    ]);
    await assert.rejects(
      stat(join(paths.agentsDir, "AGENTS.md")),
      (error) => error.code === "ENOENT"
    );
    await assert.rejects(
      stat(join(paths.piAgentDir, "AGENTS.md")),
      (error) => error.code === "ENOENT"
    );
  });
});

test("ensurePiExtensionsPresent safely upgrades published legacy metadata", async () => {
  await withFixture(async ({ paths }) => {
    const legacyTarget = join(paths.homeDir, ".codex", "AGENTS.md");
    await writeFixtureFile(paths.agentsDir, paths.installMetadataName, `${JSON.stringify({
      package: "abelworkflow",
      managedChildren: { extensions: ["legacy-extension.ts"] },
      linkedTargets: {
        [legacyTarget]: {
          sourcePath: join(paths.agentsDir, "AGENTS.md"),
          kind: "file",
          mode: "copy"
        }
      }
    })}\n`);

    const report = await ensurePiExtensionsPresent(paths);

    assert.deepEqual(report.created, [
      "extensions/gpt-responses-compat.ts",
      "extensions/k2think-compat.ts"
    ]);
    const metadata = await readInstallMetadata(paths);
    assert.equal(metadata.schemaVersion, 2);
    assert.equal(Object.hasOwn(metadata.linkedTargets, legacyTarget), false);
    assert.equal(Object.hasOwn(metadata, "managedChildren"), false);
  });
});

test("ensurePiExtensionsPresent replaces the removed directory extension with current file extensions", async () => {
  await withFixture(async ({ paths }) => {
    const oldSource = join(paths.agentsDir, "extensions/pi-gpt-responses-compat");
    const oldTarget = join(paths.piAgentDir, "extensions/pi-gpt-responses-compat");
    await mkdir(oldSource, { recursive: true });
    await mkdir(join(oldTarget, ".."), { recursive: true });
    await symlink(oldSource, oldTarget, process.platform === "win32" ? "junction" : "dir");
    await writeInstallMetadata(paths, {
      schemaVersion: 2,
      packageVersion: "1.0.0",
      workflowInstalled: true,
      managedFiles: {},
      managedCodexAgentFiles: {},
      linkedTargets: {
        [oldTarget]: { sourcePath: oldSource, kind: "dir", mode: "symlink" }
      }
    });

    const report = await ensurePiExtensionsPresent(paths);

    assert.deepEqual(report.created, [
      "extensions/gpt-responses-compat.ts",
      "extensions/k2think-compat.ts"
    ]);
    assert.ok(report.removed.includes(oldTarget));
    for (const name of ["gpt-responses-compat.ts", "k2think-compat.ts"]) {
      const target = join(paths.piAgentDir, "extensions", name);
      assert.ok(report.linked.includes(target));
      assert.equal(await readFile(target, "utf8"), "export default {};\n");
    }
    await assert.rejects(stat(oldTarget), (error) => error.code === "ENOENT");
    const metadata = await readInstallMetadata(paths);
    assert.equal(metadata.workflowInstalled, true);
    assert.deepEqual(Object.keys(metadata.managedFiles), [
      "extensions/gpt-responses-compat.ts",
      "extensions/k2think-compat.ts"
    ]);
    assert.equal(Object.hasOwn(metadata.linkedTargets, oldTarget), false);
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
    const metadata = await readInstallMetadata(paths);
    assert.deepEqual(Object.keys(metadata.managedFiles), ["skills/example/SKILL.md"]);
    assert.deepEqual(metadata.linkedTargets, {});
  });
});

test("ensureSkillPresent keeps its deployment guard live through the continuation", async () => {
  await withFixture(async ({ root, paths }) => {
    const movedDir = join(root, "moved-deploy");
    const externalDir = join(root, "external-deploy");
    await mkdir(externalDir);
    let report;

    await assert.rejects(ensureSkillPresent(paths, "example", async (currentReport, guard) => {
      report = currentReport;
      await rename(paths.agentsDir, movedDir);
      await symlink(externalDir, paths.agentsDir, process.platform === "win32" ? "junction" : "dir");
      await guard();
    }), /Deployment root changed/u);

    assert.deepEqual(report.created, ["skills/example/SKILL.md"]);
    await assert.rejects(
      stat(join(externalDir, "skills/example/SKILL.md")),
      (error) => error.code === "ENOENT"
    );
  });
});

for (const skillName of ["", ".", "..", "nested/example", "nested\\example", "bad\0name"]) {
  test(`ensureSkillPresent rejects invalid skill name ${JSON.stringify(skillName)}`, async () => {
    await withFixture(async ({ paths }) => {
      await assert.rejects(
        ensureSkillPresent(paths, skillName),
        /Invalid skill name/u
      );
      await assert.rejects(stat(paths.agentsDir), (error) => error.code === "ENOENT");
    });
  });
}

test("ensureSkillPresent rejects a missing skill before deployment writes", async () => {
  await withFixture(async ({ paths }) => {
    await rm(join(paths.packageRoot, "skills", "example"), { recursive: true, force: true });

    await assert.rejects(
      ensureSkillPresent(paths, "example"),
      /Missing required skill/u
    );
    await assert.rejects(stat(paths.agentsDir), (error) => error.code === "ENOENT");
  });
});

test("ensureSkillPresent requires SKILL.md before copying other skill files", async () => {
  await withFixture(async ({ paths }) => {
    await rm(join(paths.packageRoot, "skills", "example", "SKILL.md"));
    await writeFixtureFile(paths.packageRoot, "skills/example/config.json", "{}\n");
    await writeFixtureFile(paths.agentsDir, "skills/example/.env", "SECRET=keep\n");

    await assert.rejects(
      ensureSkillPresent(paths, "example"),
      /Missing required skill/u
    );
    assert.equal(
      await readFile(join(paths.agentsDir, "skills/example/.env"), "utf8"),
      "SECRET=keep\n"
    );
    await assert.rejects(
      stat(join(paths.agentsDir, "skills/example/config.json")),
      (error) => error.code === "ENOENT"
    );
    await assert.rejects(
      stat(join(paths.agentsDir, paths.installMetadataName)),
      (error) => error.code === "ENOENT"
    );
  });
});

test("ensureSkillPresent preserves metadata from a full install", async () => {
  await withFixture(async ({ paths }) => {
    await installWorkflow({ paths, force: false });
    const installed = await readInstallMetadata(paths);

    const result = await ensureSkillPresent(paths, "example");

    assert.deepEqual(result.created, []);
    assert.deepEqual(result.updated, []);
    assert.deepEqual(result.linked, []);
    assert.ok(result.unchanged.includes("skills/example/SKILL.md"));
    assert.deepEqual(await readInstallMetadata(paths), installed);
  });
});

test("ensureSkillPresent does not mark a partial package upgrade complete", async () => {
  await withFixture(async ({ paths }) => {
    await installWorkflow({ paths, force: false });
    await writePackageFixture(paths.packageRoot, { version: "2.0.0" });
    await writeFixtureFile(paths.packageRoot, "skills/example/SKILL.md", "# Example v2\n");
    await writeFixtureFile(paths.packageRoot, "lib/templates/workflow/AGENTS.md", "policy=v2\n");

    await ensureSkillPresent(paths, "example");

    const metadata = await readInstallMetadata(paths);
    assert.equal(metadata.packageVersion, "2.0.0");
    assert.equal(Object.hasOwn(metadata, "workflowInstalled"), false);
    assert.match(await readFile(join(paths.agentsDir, "AGENTS.md"), "utf8"), /Use local codebase retrieval/u);
  });
});

test("concurrent skill syncs preserve both ownership records", async () => {
  await withFixture(async ({ paths }) => {
    await writeFixtureFile(paths.packageRoot, "skills/alpha/SKILL.md", "# Alpha\n");
    await writeFixtureFile(paths.packageRoot, "skills/beta/SKILL.md", "# Beta\n");

    await Promise.all([
      ensureSkillPresent(paths, "alpha"),
      ensureSkillPresent(paths, "beta")
    ]);

    const metadata = await readInstallMetadata(paths);
    assert.equal(Object.hasOwn(metadata.managedFiles, "skills/alpha/SKILL.md"), true);
    assert.equal(Object.hasOwn(metadata.managedFiles, "skills/beta/SKILL.md"), true);
  });
});

test("ensureSkillPresent revokes completion when the requested skill conflicts", async () => {
  await withFixture(async ({ paths }) => {
    await installWorkflow({ paths, force: false });
    const skillPath = join(paths.agentsDir, "skills/example/SKILL.md");
    await writeFile(skillPath, "# User modified\n", "utf8");

    const report = await ensureSkillPresent(paths, "example");

    assert.deepEqual(report.conflicts, ["skills/example/SKILL.md"]);
    const metadata = await readInstallMetadata(paths);
    assert.equal(metadata.schemaVersion, 2);
    assert.equal(Object.hasOwn(metadata, "workflowInstalled"), false);
  });
});

test("ensureSkillPresent removes stale files only within the requested skill", async () => {
  await withFixture(async ({ paths }) => {
    await writeFixtureFile(paths.packageRoot, "skills/example/stale.txt", "stale\n");
    await installWorkflow({ paths, force: false });
    await rm(join(paths.packageRoot, "skills/example/stale.txt"));

    const result = await ensureSkillPresent(paths, "example");

    assert.deepEqual(result.removed, ["skills/example/stale.txt"]);
    await assert.rejects(
      stat(join(paths.agentsDir, "skills/example/stale.txt")),
      (error) => error.code === "ENOENT"
    );

    const metadata = await readInstallMetadata(paths);
    assert.equal(Object.hasOwn(metadata.managedFiles, "skills/example/stale.txt"), false);
    assert.equal(Object.hasOwn(metadata.managedFiles, "skills/example/SKILL.md"), true);
    assert.ok(Object.keys(metadata.managedFiles).length > 0);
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

test("failed link phase writes only incomplete metadata", async () => {
  await withFixture(async ({ paths }) => {
    await writeFixtureFile(paths.homeDir, ".claude/commands", "blocking file\n");

    await assert.rejects(installWorkflow({
      paths,
      force: true
    }), /conflict/u);

    const metadata = await readInstallMetadata(paths);
    assert.equal(metadata.schemaVersion, 2);
    assert.equal(Object.hasOwn(metadata, "workflowInstalled"), false);
    assert.match(await readFile(join(paths.agentsDir, "AGENTS.md"), "utf8"), /Use local codebase retrieval/u);
  });
});

test("a mid-provider link failure records links created before the error", {
  skip: process.platform === "win32"
}, async () => {
  await withFixture(async ({ paths }) => {
    const commandsDir = join(paths.homeDir, ".claude", "commands");
    const agentsTarget = join(paths.homeDir, ".claude", "CLAUDE.md");
    await mkdir(commandsDir, { recursive: true });
    await chmod(commandsDir, 0o500);
    try {
      await assert.rejects(installWorkflow({ paths, force: false }), (error) => error?.code === "EACCES");
    } finally {
      await chmod(commandsDir, 0o700);
    }

    const metadata = await readInstallMetadata(paths);
    assert.equal(Object.hasOwn(metadata, "workflowInstalled"), false);
    assert.equal(metadata.linkedTargets[agentsTarget].sourcePath, join(paths.agentsDir, "AGENTS.md"));
    assert.equal((await stat(agentsTarget)).isFile(), true);
  });
});

test("a thrown link conflict revokes completion from an earlier install", async () => {
  await withFixture(async ({ paths }) => {
    await installWorkflow({ paths, force: false });
    const commandsDir = join(paths.homeDir, ".claude/commands");
    await rm(commandsDir, { recursive: true, force: true });
    await writeFixtureFile(paths.homeDir, ".claude/commands", "blocking file\n");

    await assert.rejects(installWorkflow({ paths, force: false }), /conflict/u);

    assert.equal(Object.hasOwn(await readInstallMetadata(paths), "workflowInstalled"), false);
  });
});

test("an asset write failure revokes completion from an earlier install", {
  skip: process.platform === "win32"
}, async () => {
  await withFixture(async ({ paths }) => {
    await installWorkflow({ paths, force: false });
    const commandsDir = join(paths.agentsDir, "commands");
    await writeFixtureFile(paths.packageRoot, "lib/templates/workflow/commands/abel-init.md", "# init v2\n");
    await chmod(commandsDir, 0o500);
    try {
      await assert.rejects(installWorkflow({ paths, force: false }), (error) => error?.code === "EACCES");
    } finally {
      await chmod(commandsDir, 0o700);
    }

    assert.equal(Object.hasOwn(await readInstallMetadata(paths), "workflowInstalled"), false);
  });
});

test("asset preflight failures revoke completion for full and partial sync", async () => {
  await withFixture(async ({ root, paths }) => {
    await installWorkflow({ paths, force: false });
    const skillsDir = join(paths.agentsDir, "skills");
    const outside = join(root, "outside");
    await rm(skillsDir, { recursive: true, force: true });
    await mkdir(outside);
    await writeFile(join(outside, "sentinel"), "preserve\n", "utf8");
    await symlink(outside, skillsDir, process.platform === "win32" ? "junction" : "dir");

    for (const run of [
      () => installWorkflow({ paths, force: false }),
      () => ensureSkillPresent(paths, "example")
    ]) {
      const metadata = await readInstallMetadata(paths);
      await writeInstallMetadata(paths, { ...metadata, workflowInstalled: true });
      await assert.rejects(run(), /Invalid managed file path/u);
      assert.equal(Object.hasOwn(await readInstallMetadata(paths), "workflowInstalled"), false);
      assert.equal(await readFile(join(outside, "sentinel"), "utf8"), "preserve\n");
    }
  });
});

test("asset conflicts prevent completion metadata on a new install", async () => {
  await withFixture(async ({ paths }) => {
    await writeFixtureFile(paths.agentsDir, "AGENTS.md", "custom policy\n");

    const result = await installWorkflow({ paths, force: false });
    const metadata = await readInstallMetadata(paths);

    assert.ok(result.conflicts.includes("AGENTS.md"));
    assert.equal(Object.hasOwn(metadata, "workflowInstalled"), false);
    assert.equal(Object.hasOwn(metadata.managedFiles, "AGENTS.md"), false);
  });
});

test("a later conflict revokes previously complete install metadata", async () => {
  await withFixture(async ({ paths }) => {
    await installWorkflow({ paths, force: false });
    assert.equal((await readInstallMetadata(paths)).workflowInstalled, true);
    await writeFixtureFile(paths.agentsDir, "AGENTS.md", "custom policy\n");

    const result = await installWorkflow({ paths, force: false });
    const metadata = await readInstallMetadata(paths);

    assert.ok(result.conflicts.includes("AGENTS.md"));
    assert.equal(Object.hasOwn(metadata, "workflowInstalled"), false);
    assert.ok(Object.hasOwn(metadata.managedFiles, "AGENTS.md"));
  });
});

test("a provider link conflict also revokes previously complete install metadata", async () => {
  await withFixture(async ({ paths }) => {
    const target = join(paths.homeDir, ".codex", "AGENTS.md");
    await installWorkflow({ paths, force: false });
    await rm(target);
    await writeFixtureFile(target, "", "user provider policy\n");

    const result = await installWorkflow({ paths, force: false });
    const metadata = await readInstallMetadata(paths);

    assert.ok(result.conflicts.includes(target));
    assert.equal(Object.hasOwn(metadata, "workflowInstalled"), false);
    assert.equal(await readFile(target, "utf8"), "user provider policy\n");
  });
});
