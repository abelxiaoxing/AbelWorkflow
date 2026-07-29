import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  symlink,
  writeFile
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  configureProviderWithMetadata,
  runFullInit
} from "../lib/cli/main.mjs";
import {
  getPreviousManagedCodexAgentFiles,
  readInstallMetadata,
  writeInstallMetadata
} from "../lib/installer/state.mjs";

function scriptedRuntime(decisions, events) {
  return {
    installWorkflow: async () => events.push("workflow"),
    confirm: async ({ message }) => {
      events.push(`confirm:${message}`);
      return decisions.shift() ?? false;
    },
    commandExists: (tool) => {
      events.push(`exists:${tool}`);
      return true;
    },
    installClaude: async () => events.push("install:claude"),
    configureClaude: async () => events.push("configure:claude"),
    installCodex: async () => events.push("install:codex"),
    configureCodex: async () => events.push("configure:codex"),
    installPi: async () => events.push("install:pi"),
    configurePi: async () => events.push("configure:pi"),
    configureGrok: async () => events.push("configure:grok"),
    configureContext7: async () => events.push("configure:context7"),
    success: () => events.push("success")
  };
}

test("full-init runs the install and accepted actions in prompt order", async () => {
  const events = [];
  await runFullInit(
    { paths: {}, force: true },
    scriptedRuntime(Array(8).fill(true), events)
  );

  assert.deepEqual(events.filter((event) => !event.startsWith("confirm:")), [
    "workflow",
    "install:claude",
    "exists:claude",
    "configure:claude",
    "install:codex",
    "exists:codex",
    "configure:codex",
    "install:pi",
    "exists:pi",
    "configure:pi",
    "configure:grok",
    "configure:context7",
    "success"
  ]);
});

test("full-init completes after every optional action is declined", async () => {
  const events = [];
  await runFullInit(
    { paths: {}, force: false },
    scriptedRuntime(Array(8).fill(false), events)
  );

  assert.deepEqual(events.filter((event) => !event.startsWith("confirm:")), [
    "workflow",
    "exists:claude",
    "exists:codex",
    "exists:pi",
    "success"
  ]);
});

test("full-init default decisions configure detected CLIs without installing optional tools", async () => {
  const events = [];
  const runtime = scriptedRuntime([], events);
  runtime.confirm = async ({ message, initialValue }) => {
    events.push(`confirm:${message}`);
    return initialValue;
  };

  await runFullInit({ paths: {}, force: false }, runtime);
  assert.deepEqual(events.filter((event) => !event.startsWith("confirm:")), [
    "workflow",
    "exists:claude",
    "configure:claude",
    "exists:codex",
    "configure:codex",
    "exists:pi",
    "configure:pi",
    "success"
  ]);
});

test("full-init stops before prompts and success when workflow installation fails", async () => {
  const events = [];
  const runtime = scriptedRuntime([], events);
  runtime.installWorkflow = async () => {
    events.push("workflow");
    throw new Error("工作流安装存在冲突");
  };

  await assert.rejects(
    runFullInit({ paths: {}, force: false }, runtime),
    /安装存在冲突/u
  );
  assert.deepEqual(events, ["workflow"]);
});

test("full-init stops at a cancelled prompt without reporting success", async () => {
  const events = [];
  const runtime = scriptedRuntime([], events);
  runtime.confirm = async ({ message }) => {
    events.push(`confirm:${message}`);
    throw new Error("用户取消");
  };

  await assert.rejects(
    runFullInit({ paths: {}, force: false }, runtime),
    /用户取消/u
  );
  assert.deepEqual(events, [
    "workflow",
    "confirm:是否安装或更新 Claude Code CLI？"
  ]);
});

test("concurrent Provider metadata updates preserve both ownership changes", async () => {
  const agentsDir = await mkdtemp(join(tmpdir(), "abelworkflow-provider-lock-"));
  const paths = {
    agentsDir,
    installMetadataName: ".abelworkflow-install.json"
  };
  await writeInstallMetadata(paths, {
    schemaVersion: 2,
    packageVersion: "1.0.0",
    workflowInstalled: true,
    managedFiles: {},
    managedCodexAgentFiles: {},
    linkedTargets: {}
  });

  const update = (name, hash) => configureProviderWithMetadata(paths, async (metadata) => {
    await new Promise((resolve) => setTimeout(resolve, 25));
    return {
      managedCodexAgentFiles: {
        ...getPreviousManagedCodexAgentFiles(metadata),
        [name]: hash
      }
    };
  });

  try {
    await Promise.all([
      update("one.toml", "1".repeat(64)),
      update("two.toml", "2".repeat(64))
    ]);
    const metadata = await readInstallMetadata(paths);
    assert.deepEqual(metadata.managedCodexAgentFiles, {
      "one.toml": "1".repeat(64),
      "two.toml": "2".repeat(64)
    });
    assert.equal(metadata.workflowInstalled, true);
  } finally {
    await rm(agentsDir, { recursive: true, force: true });
  }
});

test("Provider metadata commit rejects deployment-root replacement", async () => {
  const root = await mkdtemp(join(tmpdir(), "abelworkflow-provider-root-"));
  const agentsDir = join(root, "deploy");
  const movedDir = join(root, "moved");
  const externalDir = join(root, "external");
  const metadataName = ".abelworkflow-install.json";
  const paths = { agentsDir, installMetadataName: metadataName };
  const externalMetadata = `${JSON.stringify({
    schemaVersion: 2,
    packageVersion: "external",
    managedFiles: {},
    managedCodexAgentFiles: {},
    linkedTargets: {}
  })}\n`;
  await mkdir(agentsDir);
  await mkdir(externalDir);
  await writeInstallMetadata(paths, {
    schemaVersion: 2,
    packageVersion: "1.0.0",
    workflowInstalled: true,
    managedFiles: {},
    managedCodexAgentFiles: {},
    linkedTargets: {}
  });
  await writeFile(join(externalDir, metadataName), externalMetadata);

  try {
    await assert.rejects(configureProviderWithMetadata(paths, async (_metadata, guard) => {
      await rename(agentsDir, movedDir);
      await symlink(externalDir, agentsDir, process.platform === "win32" ? "junction" : "dir");
      await guard();
      await writeFile(join(externalDir, "provider-side-effect"), "unexpected\n");
      return { managedCodexAgentFiles: {} };
    }), /Deployment root changed/u);
    assert.equal(await readFile(join(externalDir, metadataName), "utf8"), externalMetadata);
    await assert.rejects(readFile(join(externalDir, "provider-side-effect")), /ENOENT/u);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
