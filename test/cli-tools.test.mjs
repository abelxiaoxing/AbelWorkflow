import assert from "node:assert/strict";
import test from "node:test";
import {
  buildCliToolInstallCommand,
  getNpmInstallHelp,
  getRunCommandSpawnOptions
} from "../lib/tools/cli-installer.mjs";

test("getRunCommandSpawnOptions preserves platform contracts", () => {
  const platforms = ["win32", "linux", "darwin", "freebsd", "unknown"];
  for (const platform of platforms) {
    assert.deepEqual(getRunCommandSpawnOptions(platform), {
      stdio: "inherit",
      shell: platform === "win32"
    });
  }
});

test("getRunCommandSpawnOptions default preserves ABELWORKFLOW_TEST_PLATFORM override", { concurrency: false }, () => {
  const previousPlatform = process.env.ABELWORKFLOW_TEST_PLATFORM;
  process.env.ABELWORKFLOW_TEST_PLATFORM = "win32";

  try {
    assert.deepEqual(getRunCommandSpawnOptions(), {
      stdio: "inherit",
      shell: true
    });
  } finally {
    if (previousPlatform === undefined) {
      delete process.env.ABELWORKFLOW_TEST_PLATFORM;
      return;
    }
    process.env.ABELWORKFLOW_TEST_PLATFORM = previousPlatform;
  }
});

test("buildCliToolInstallCommand always uses npm global install syntax", () => {
  assert.deepEqual(buildCliToolInstallCommand({
    packageName: "@anthropic-ai/claude-code"
  }), {
    command: "npm",
    args: ["install", "-g", "@anthropic-ai/claude-code", "--force"]
  });
  assert.deepEqual(buildCliToolInstallCommand({
    packageName: "@earendil-works/pi-coding-agent",
    skipScripts: true
  }), {
    command: "npm",
    args: ["install", "-g", "--ignore-scripts", "@earendil-works/pi-coding-agent", "--force"]
  });
});

test("getNpmInstallHelp returns mainland-friendly Node npm download guidance", () => {
  assert.deepEqual(getNpmInstallHelp("win32"), {
    platformLabel: "Windows",
    mainlandUrl: "https://npmmirror.com/mirrors/node/",
    officialUrl: "https://nodejs.org/en/download/"
  });
  assert.deepEqual(getNpmInstallHelp("darwin").platformLabel, "macOS");
  assert.deepEqual(getNpmInstallHelp("linux").platformLabel, "Linux");
});
