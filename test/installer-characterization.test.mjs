import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const repoRoot = new URL("../", import.meta.url);

function mkdtempAgentsHome() {
  return mkdtempSync(join(tmpdir(), "abelworkflow-source-"));
}

function copySourceInstallFixture(agentsDir) {
  mkdirSync(agentsDir, { recursive: true });
  for (const entry of [
    "bin",
    "lib",
    "skills",
    "extensions",
    "AGENTS.md",
    "README.md",
    "package.json",
    ".gitignore"
  ]) {
    cpSync(new URL(entry, repoRoot), join(agentsDir, entry), { recursive: true });
  }
  symlinkSync(new URL("node_modules", repoRoot), join(agentsDir, "node_modules"), "dir");
}

test("package-root install deploys Pi extensions to the persistent agents dir", () => {
  const homeDir = mkdtempAgentsHome();
  try {
    const result = spawnSync(process.execPath, ["bin/abelworkflow.mjs", "install"], {
      cwd: new URL("../", import.meta.url),
      env: {
        ...process.env,
        HOME: homeDir,
        USERPROFILE: homeDir,
        NO_COLOR: "1"
      },
      encoding: "utf8"
    });

    assert.equal(result.status, 0, result.stderr || result.stdout);
    const extensionPath = join(homeDir, ".pi", "agent", "extensions", "pi-gpt-responses-compat");
    const linkedExtension = readFileSync(join(extensionPath, "index.ts"), "utf8");
    const compatibility = readFileSync(join(extensionPath, "compat.mjs"), "utf8");

    assert.equal(existsSync(join(homeDir, ".agents", "extensions")), true);
    assert.equal(lstatSync(extensionPath).isSymbolicLink(), true);
    assert.match(linkedExtension, /compat\.mjs/u);
    assert.match(compatibility, /before_provider_request/u);
    assert.doesNotMatch(compatibility, /globalThis\.fetch|rejectUnauthorized/u);
  } finally {
    rmSync(homeDir, { recursive: true, force: true });
  }
});

test("install migrates a legacy Pi prompts symlink without corrupting managed commands", () => {
  const homeDir = mkdtempAgentsHome();
  const agentsDir = join(homeDir, ".agents");
  const commandsDir = join(agentsDir, "commands");
  const piAgentDir = join(homeDir, ".pi", "agent");
  const promptsDir = join(piAgentDir, "prompts");
  const commandName = "abel-init.md";
  const commandPath = join(commandsDir, commandName);
  const sourceContent = readFileSync(new URL(`lib/templates/workflow/commands/${commandName}`, repoRoot), "utf8");

  try {
    mkdirSync(commandsDir, { recursive: true });
    mkdirSync(piAgentDir, { recursive: true });
    writeFileSync(commandPath, sourceContent, "utf8");
    symlinkSync(commandsDir, promptsDir, process.platform === "win32" ? "junction" : "dir");

    const result = spawnSync(process.execPath, ["bin/abelworkflow.mjs", "install"], {
      cwd: new URL("../", import.meta.url),
      env: {
        ...process.env,
        HOME: homeDir,
        USERPROFILE: homeDir,
        NO_COLOR: "1"
      },
      encoding: "utf8"
    });

    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.ok(lstatSync(promptsDir).isDirectory());
    assert.ok(lstatSync(commandPath).isFile());
    const promptStat = lstatSync(join(promptsDir, commandName));
    if (process.platform === "win32") assert.ok(promptStat.isFile() || promptStat.isSymbolicLink());
    else assert.ok(promptStat.isSymbolicLink());
    assert.equal(readFileSync(commandPath, "utf8"), sourceContent);
  } finally {
    rmSync(homeDir, { recursive: true, force: true });
  }
});

test("install preserves an unknown self-referential managed command symlink", {
  skip: process.platform === "win32"
}, () => {
  const homeDir = mkdtempAgentsHome();
  const commandsDir = join(homeDir, ".agents", "commands");
  const commandName = "abel-init.md";
  const commandPath = join(commandsDir, commandName);

  try {
    mkdirSync(commandsDir, { recursive: true });
    symlinkSync(commandPath, commandPath, "file");

    const result = spawnSync(process.execPath, ["bin/abelworkflow.mjs", "install"], {
      cwd: new URL("../", import.meta.url),
      env: {
        ...process.env,
        HOME: homeDir,
        USERPROFILE: homeDir,
        NO_COLOR: "1"
      },
      encoding: "utf8"
    });

    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.ok(lstatSync(commandPath).isSymbolicLink());
  } finally {
    rmSync(homeDir, { recursive: true, force: true });
  }
});

test("source-clone install fails before mutation and force cannot bypass migration guidance", () => {
  const homeDir = mkdtempAgentsHome();
  const agentsDir = join(homeDir, ".agents");
  try {
    copySourceInstallFixture(agentsDir);
    const agentsBefore = readFileSync(join(agentsDir, "AGENTS.md"), "utf8");
    const designBefore = readFileSync(join(agentsDir, "lib", "templates", "workflow", "commands", "abel-design.md"), "utf8");
    const result = spawnSync(process.execPath, ["bin/abelworkflow.mjs", "install", "--force"], {
      cwd: agentsDir,
      env: {
        ...process.env,
        HOME: homeDir,
        USERPROFILE: homeDir,
        NO_COLOR: "1"
      },
      encoding: "utf8"
    });

    assert.equal(result.status, 1);
    assert.match(result.stderr || result.stdout, /手动迁移/u);
    assert.match(result.stderr || result.stdout, /--force/u);
    assert.equal(readFileSync(join(agentsDir, "AGENTS.md"), "utf8"), agentsBefore);
    assert.equal(readFileSync(join(agentsDir, "lib", "templates", "workflow", "commands", "abel-design.md"), "utf8"), designBefore);
    assert.equal(existsSync(join(homeDir, ".codex", "AGENTS.md")), false);
  } finally {
    rmSync(homeDir, { recursive: true, force: true });
  }
});
