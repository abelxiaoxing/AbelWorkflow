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

function mkdtempInstallHome() {
  return mkdtempSync(join(tmpdir(), "abelworkflow-source-"));
}

function copyPackageIntoDeployment(agentsDir) {
  mkdirSync(agentsDir, { recursive: true });
  for (const entry of [
    "bin",
    "lib",
    "skills",
    "AGENTS.md",
    "README.md",
    "package.json",
    ".gitignore"
  ]) {
    cpSync(new URL(entry, repoRoot), join(agentsDir, entry), { recursive: true });
  }
  symlinkSync(new URL("node_modules", repoRoot), join(agentsDir, "node_modules"), "dir");
}

test("install preserves an unknown self-referential managed command symlink", {
  skip: process.platform === "win32"
}, () => {
  const homeDir = mkdtempInstallHome();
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

    assert.equal(result.status, 1, result.stderr || result.stdout);
    assert.match(result.stderr || result.stdout, /冲突/u);
    assert.ok(lstatSync(commandPath).isSymbolicLink());
  } finally {
    rmSync(homeDir, { recursive: true, force: true });
  }
});

test("CLI install rejects overlapping source and deployment roots before mutation", () => {
  const homeDir = mkdtempInstallHome();
  const agentsDir = join(homeDir, ".agents");
  try {
    copyPackageIntoDeployment(agentsDir);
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
    assert.match(result.stderr || result.stdout, /源码目录 packageRoot/u);
    assert.match(result.stderr || result.stdout, /部署目录 agentsDir/u);
    assert.match(result.stderr || result.stdout, /--force/u);
    assert.equal(readFileSync(join(agentsDir, "AGENTS.md"), "utf8"), agentsBefore);
    assert.equal(readFileSync(join(agentsDir, "lib", "templates", "workflow", "commands", "abel-design.md"), "utf8"), designBefore);
    assert.equal(existsSync(join(homeDir, ".codex", "AGENTS.md")), false);
  } finally {
    rmSync(homeDir, { recursive: true, force: true });
  }
});
