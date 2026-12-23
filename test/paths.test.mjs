import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix, relative, resolve, win32 } from "node:path";
import test from "node:test";

import { containsPath, createPaths, getPlatform, isWindows, pathToLabel } from "../lib/paths.mjs";

function withTempDirectory(run) {
  const directory = mkdtempSync(join(tmpdir(), "abelworkflow-paths-"));
  try {
    run(directory);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test("createPaths resolves roots to absolute paths", () => {
  withTempDirectory((directory) => {
    const homeDir = relative(process.cwd(), join(directory, "home"));
    const packageRoot = relative(process.cwd(), join(directory, "source"));
    const agentsDir = relative(process.cwd(), join(directory, "deployment"));

    const paths = createPaths({ homeDir, packageRoot, agentsDir });

    assert.equal(paths.homeDir, resolve(homeDir));
    assert.equal(paths.packageRoot, resolve(packageRoot));
    assert.equal(paths.agentsDir, resolve(agentsDir));
    assert.equal(paths.piAgentDir, join(resolve(homeDir), ".pi", "agent"));
    assert.equal(paths.codexTemplateConfigPath, join(resolve(packageRoot), "lib", "templates", "codex", "config-base.toml"));
  });
});

test("createPaths rejects equal and nested source/deployment roots even with force", () => {
  withTempDirectory((directory) => {
    const source = join(directory, "source");
    const deployment = join(directory, "deployment");
    const cases = [
      { packageRoot: source, agentsDir: source },
      { packageRoot: source, agentsDir: join(source, ".agents") },
      { packageRoot: source, agentsDir: join(source, "..deploy") },
      { packageRoot: join(deployment, "source"), agentsDir: deployment },
      { packageRoot: join(deployment, "..source"), agentsDir: deployment }
    ];

    for (const roots of cases) {
      assert.throws(
        () => createPaths({ ...roots, force: true }),
        (error) => error instanceof Error
          && /手动移动已有源码目录/u.test(error.message)
          && /--force/u.test(error.message),
        JSON.stringify(roots)
      );
    }
  });
});

test("containsPath uses path-segment boundaries with Windows semantics", () => {
  assert.equal(containsPath("C:\\source", "C:\\source\\..deploy", win32), true);
  assert.equal(containsPath("C:\\source", "C:\\source-sibling", win32), false);
  assert.equal(containsPath("C:\\source", "D:\\source\\deploy", win32), false);
});

test("platform helpers use explicit dependency injection", () => {
  assert.equal(getPlatform("win32"), "win32");
  assert.equal(getPlatform("linux"), "linux");
  assert.equal(isWindows("win32"), true);
  assert.equal(isWindows("linux"), false);
});

test("pathToLabel only labels the home directory and its descendants", () => {
  const homeDir = "/home/user";

  assert.equal(pathToLabel(homeDir, homeDir, posix), "~");
  assert.equal(pathToLabel("/home/user/projects/app", homeDir, posix), "~/projects/app");
  assert.equal(pathToLabel("/home/user2/projects", homeDir, posix), "/home/user2/projects");
  assert.equal(pathToLabel("/srv/home/user/projects", homeDir, posix), "/srv/home/user/projects");
});

test("pathToLabel supports Windows path-segment semantics", () => {
  const homeDir = "C:\\Users\\user";

  assert.equal(pathToLabel(homeDir, homeDir, win32), "~");
  assert.equal(pathToLabel("C:\\Users\\user\\Documents", homeDir, win32), "~\\Documents");
  assert.equal(pathToLabel("C:\\Users\\user2", homeDir, win32), "C:\\Users\\user2");
  assert.equal(pathToLabel("D:\\backup\\C:\\Users\\user", homeDir, win32), "D:\\backup\\C:\\Users\\user");
});

test("createPaths rejects existing filesystem aliases", () => {
  withTempDirectory((directory) => {
    const source = join(directory, "source");
    const alias = join(directory, "source-alias");
    mkdirSync(source, { recursive: true });
    symlinkSync(source, alias, process.platform === "win32" ? "junction" : "dir");

    assert.throws(
      () => createPaths({ packageRoot: source, agentsDir: alias }),
      /手动移动已有源码目录/u
    );
  });
});
