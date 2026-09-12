import assert from "node:assert/strict";
import test from "node:test";
import {
  buildCliToolInstallCommand,
  detectPackageManager,
  getNpmInstallHelp,
  installCadence,
  installCliTool,
  getRunCommandSpawnOptions
} from "../lib/tools/cli-installer.mjs";

test("Pi CLI installation reports success or failure without installing extensions", async () => {
  const scenarios = [
    {
      name: "bun preferred when present",
      present: (command) => command === "bun" || command === "npm",
      expected: ["bun", ["add", "-g", "--ignore-scripts", "@earendil-works/pi-coding-agent"]]
    },
    {
      name: "npm fallback when bun is absent",
      present: (command) => command === "npm",
      expected: ["npm", ["install", "-g", "--ignore-scripts", "@earendil-works/pi-coding-agent", "--force"]]
    }
  ];
  for (const failure of [false, true]) {
    for (const { present, expected } of scenarios) {
      const calls = [];
      const operation = installCliTool("pi", {}, {
        commandExists: (command) => present(command),
        spinner: () => ({ start() {}, stop() {}, cancel() {} }),
        runCommand: async (command, args) => {
          calls.push([command, args]);
          if (failure) throw new Error("installation failed");
        }
      });
      if (failure) await assert.rejects(operation, /installation failed/u);
      else assert.equal(await operation, true);
      assert.deepEqual(calls, [expected]);
    }
  }
});

test("skipping CLI installation returns false without running commands", async () => {
  for (const commandsPresent of [false, true]) {
    assert.equal(await installCliTool("pi", { confirmOrCancel: async () => false }, {
      commandExists: () => commandsPresent,
      runCommand: async () => assert.fail("installation was skipped")
    }), false);
  }
});

test("Cadence installation uses Pi and propagates failures", async () => {
  const calls = [];
  await installCadence(async (...args) => { calls.push(args); });
  assert.deepEqual(calls, [["pi", ["install", "npm:@abelxiaoxing/cadence"]]]);
  await assert.rejects(installCadence(async () => { throw new Error("cadence failed"); }), /cadence failed/u);
});

test("getRunCommandSpawnOptions preserves platform contracts", () => {
  const platforms = ["win32", "linux", "darwin", "freebsd", "unknown"];
  for (const platform of platforms) {
    assert.deepEqual(getRunCommandSpawnOptions(platform), {
      stdio: "inherit",
      shell: platform === "win32"
    });
  }
});

test("detectPackageManager prefers bun, falls back to npm", () => {
  const present = (names) => (command) => names.includes(command);
  assert.equal(detectPackageManager(present(["bun", "npm"])), "bun");
  assert.equal(detectPackageManager(present(["npm"])), "npm");
  assert.equal(detectPackageManager(present(["bun"])), "bun");
  assert.equal(detectPackageManager(present([])), null);
});

test("buildCliToolInstallCommand emits npm or bun global install syntax", () => {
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
  assert.deepEqual(buildCliToolInstallCommand({
    packageManager: "bun",
    packageName: "@anthropic-ai/claude-code"
  }), {
    command: "bun",
    args: ["add", "-g", "@anthropic-ai/claude-code"]
  });
  assert.deepEqual(buildCliToolInstallCommand({
    packageManager: "bun",
    packageName: "@earendil-works/pi-coding-agent",
    skipScripts: true
  }), {
    command: "bun",
    args: ["add", "-g", "--ignore-scripts", "@earendil-works/pi-coding-agent"]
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
