import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  configureContext7Env,
  configureGrokSearchEnv,
  grokDefaults,
  readSkillEnvFile,
  updateSkillEnvFile
} from "../lib/providers/skills.mjs";
import { createPaths } from "../lib/paths.mjs";
import { withDeploymentLock } from "../lib/installer/lock.mjs";

const grokRoot = new URL("../skills/grok-search/", import.meta.url);

async function backupNames(directory) {
  return (await readdir(directory)).filter((name) => name.includes(".abelworkflow.bak."));
}

test("reading an existing skill env repairs its private mode", {
  skip: process.platform === "win32"
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), "abelworkflow-skill-env-"));
  const target = join(directory, ".env");
  await writeFile(target, "EXISTING=value\n", { mode: 0o644 });

  assert.deepEqual(await readSkillEnvFile(target), { EXISTING: "value" });
  assert.equal((await stat(target)).mode & 0o777, 0o600);
  assert.deepEqual(await backupNames(directory), []);
});

test("skill env updates preserve unknown fields and secure files and backups", {
  skip: process.platform === "win32"
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), "abelworkflow-skill-env-"));
  const target = join(directory, ".env");
  await writeFile(target, "UNKNOWN_FIELD=keep\nGROK_MODEL=old\n", { mode: 0o644 });

  const result = await updateSkillEnvFile(target, { GROK_MODEL: "new" });

  assert.equal(result.status, "updated");
  assert.deepEqual(
    Object.fromEntries((await readFile(target, "utf8")).trim().split("\n").map((line) => line.split("="))),
    { GROK_MODEL: "new", UNKNOWN_FIELD: "keep" }
  );
  assert.equal((await stat(target)).mode & 0o777, 0o600);
  const backups = await backupNames(directory);
  assert.equal(backups.length, 1);
  assert.equal((await stat(join(directory, backups[0]))).mode & 0o777, 0o600);
});

test("identical skill env update does not rewrite or create a backup", async () => {
  const directory = await mkdtemp(join(tmpdir(), "abelworkflow-skill-env-"));
  const target = join(directory, ".env");
  await writeFile(target, "EXISTING=value\n", { mode: 0o600 });
  const before = await stat(target);

  const result = await updateSkillEnvFile(target, { EXISTING: "value" });
  const after = await stat(target);

  assert.equal(result.status, "unchanged");
  assert.equal(after.mtimeMs, before.mtimeMs);
  assert.deepEqual(await backupNames(directory), []);
});

test("skill env updates preserve unknown quoted credentials byte-for-byte", async () => {
  const directory = await mkdtemp(join(tmpdir(), "abelworkflow-skill-env-"));
  const target = join(directory, ".env");
  const unknownLines = [
    "# user credentials",
    `UNKNOWN_TOKEN='secret with "quote"'`,
    `UNKNOWN_BACKSLASH='secret\\path'`
  ];
  await writeFile(target, [...unknownLines, "GROK_MODEL=old", ""].join("\n"), { mode: 0o600 });

  await updateSkillEnvFile(target, { GROK_MODEL: "new" });

  const content = await readFile(target, "utf8");
  assert.ok(content.startsWith(`${unknownLines.join("\n")}\n`));
  assert.match(content, /^GROK_MODEL=new$/mu);
  assert.deepEqual(await readSkillEnvFile(target), {
    UNKNOWN_TOKEN: `secret with "quote"`,
    UNKNOWN_BACKSLASH: "secret\\path",
    GROK_MODEL: "new"
  });
});

test("managed quoted credentials roundtrip without needless rewrites", async () => {
  const directory = await mkdtemp(join(tmpdir(), "abelworkflow-skill-env-"));
  const target = join(directory, ".env");
  const original = `GROK_API_KEY='secret\\path with "quote"'\n`;
  await writeFile(target, original, { mode: 0o600 });

  const unchanged = await updateSkillEnvFile(target, {
    GROK_API_KEY: `secret\\path with "quote"`
  });
  assert.equal(unchanged.status, "unchanged");
  assert.equal(await readFile(target, "utf8"), original);

  await updateSkillEnvFile(target, { GROK_API_KEY: `new\\path with "quote"` });
  assert.equal((await readSkillEnvFile(target)).GROK_API_KEY, `new\\path with "quote"`);
});

test("duplicate skill env assignments preserve the first runtime value", async () => {
  const directory = await mkdtemp(join(tmpdir(), "abelworkflow-skill-env-"));
  const target = join(directory, ".env");
  await writeFile(target, "GROK_API_KEY=first\nGROK_API_KEY=second\n", { mode: 0o600 });

  const existing = await readSkillEnvFile(target);
  assert.equal(existing.GROK_API_KEY, "first");

  await updateSkillEnvFile(target, { GROK_API_KEY: existing.GROK_API_KEY });
  assert.equal(await readFile(target, "utf8"), "GROK_API_KEY=first\n");
});

test("an empty first skill env assignment blocks stale duplicate credentials", async () => {
  const directory = await mkdtemp(join(tmpdir(), "abelworkflow-skill-env-"));
  const target = join(directory, ".env");
  await writeFile(target, "GROK_API_KEY=\nGROK_API_KEY=stale\n", { mode: 0o600 });

  const existing = await readSkillEnvFile(target);
  assert.equal(existing.GROK_API_KEY, "");

  await updateSkillEnvFile(target, { GROK_API_KEY: existing.GROK_API_KEY });
  assert.equal(await readFile(target, "utf8"), "");
});

test("Grok installer and env example use the packaged runtime default", async () => {
  const defaults = JSON.parse(await readFile(new URL("defaults.json", grokRoot), "utf8"));
  const example = await readFile(new URL(".env.example", grokRoot), "utf8");
  const configuredModel = example.match(/^GROK_MODEL=(.+)$/mu)?.[1];

  assert.equal(defaults.model, "grok-4.20-non-reasoning");
  assert.equal(grokDefaults.model, defaults.model);
  assert.equal(configuredModel, defaults.model);
});

test("Tavily configuration hints and persists its API URL", async () => {
  const source = await readFile(new URL("../lib/providers/skills.mjs", import.meta.url), "utf8");

  assert.match(
    source,
    /message: "Tavily API URL",\s+existingValue: existing\.TAVILY_API_URL,\s+placeholder: "https:\/\/api\.tavily\.com"/u
  );
  assert.match(source, /TAVILY_API_URL: normalizedTavilyUrl/u);
});

test("Grok and Tavily configuration validate and normalize HTTP base URLs", async () => {
  const root = await mkdtemp(join(tmpdir(), "abelworkflow-skill-url-"));
  const paths = createPaths({
    homeDir: join(root, "home"),
    packageRoot: join(root, "package"),
    agentsDir: join(root, "deployment")
  });
  const skillDir = join(paths.agentsDir, "skills", "grok-search");
  await mkdir(skillDir, { recursive: true });
  const answers = [" https://grok.example/v1 ", "  model  ", "https://tavily.example/"];
  try {
    await configureGrokSearchEnv(paths, async (_paths, continuation) => (
      withDeploymentLock(paths, continuation)
    ), {
      assertNotCancelled: () => {},
      confirmOrCancel: async () => true,
      passwordOrExisting: async ({ message }) => message.includes("Tavily") ? "tavily-key" : "grok-key",
      required: () => () => undefined
    }, {
      log: { step: () => {} },
      text: async (options) => {
        if (options.message.includes("URL")) {
          assert.match(options.validate("ftp://invalid.example"), /HTTP\(S\).*URL/u);
          assert.match(options.validate("https://user:secret@example.com"), /HTTP\(S\).*URL/u);
        }
        return answers.shift();
      }
    });

    const env = await readSkillEnvFile(join(skillDir, ".env"));
    assert.equal(env.GROK_API_URL, "https://grok.example/v1");
    assert.equal(env.GROK_MODEL, "model");
    assert.equal(env.TAVILY_API_URL, "https://tavily.example/");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("skill configuration rejects deployment-root replacement before writing secrets", async () => {
  for (const { name, configure, localEnv, externalEnv, promptApi, runtime } of [
    {
      name: "grok-search",
      configure: configureGrokSearchEnv,
      localEnv: "GROK_API_KEY=old-key\nGROK_MODEL=old-model\n",
      externalEnv: "EXTERNAL_GROK=keep\n",
      promptApi: {
        assertNotCancelled: () => {},
        confirmOrCancel: async () => false,
        passwordOrExisting: async () => "new-key",
        required: () => () => undefined
      },
      runtime: {
        log: { step: () => {} },
        text: null
      }
    },
    {
      name: "context7-auto-research",
      configure: configureContext7Env,
      localEnv: "CONTEXT7_API_KEY=old-key\n",
      externalEnv: "EXTERNAL_CONTEXT7=keep\n",
      promptApi: null,
      runtime: {}
    }
  ]) {
    const root = await mkdtemp(join(tmpdir(), "abelworkflow-skill-root-"));
    const paths = createPaths({
      homeDir: join(root, "home"),
      packageRoot: join(root, "package"),
      agentsDir: join(root, "deployment")
    });
    const movedDir = join(root, "moved");
    const externalDir = join(root, "external");
    const localPath = join(paths.agentsDir, "skills", name, ".env");
    const externalPath = join(externalDir, "skills", name, ".env");
    await mkdir(join(localPath, ".."), { recursive: true });
    await mkdir(join(externalPath, ".."), { recursive: true });
    await writeFile(localPath, localEnv, { mode: 0o600 });
    await writeFile(externalPath, externalEnv, { mode: 0o600 });
    let replaced = false;
    const replaceRoot = async () => {
      if (replaced) return;
      replaced = true;
      await rename(paths.agentsDir, movedDir);
      await symlink(externalDir, paths.agentsDir, process.platform === "win32" ? "junction" : "dir");
    };
    const withSkill = async (inputPaths, continuation) => {
      assert.equal(inputPaths, paths);
      assert.equal(typeof continuation, "function");
      return withDeploymentLock(paths, continuation);
    };

    try {
      const currentPromptApi = promptApi ?? {
        passwordOrExisting: async () => {
          await replaceRoot();
          return "new-key";
        }
      };
      const currentRuntime = name === "grok-search"
        ? {
            ...runtime,
            text: async ({ message }) => {
              await replaceRoot();
              return message.includes("模型") ? "new-model" : "https://grok.example/v1";
            }
          }
        : runtime;

      await assert.rejects(
        configure(paths, withSkill, currentPromptApi, currentRuntime),
        /Deployment root changed/u,
        name
      );
      assert.equal(await readFile(join(movedDir, "skills", name, ".env"), "utf8"), localEnv, name);
      assert.equal(await readFile(externalPath, "utf8"), externalEnv, name);
      assert.deepEqual((await readdir(join(externalDir, "skills", name))).sort(), [".env"], name);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});

test("skill configuration forwards the complete custom Paths object", async () => {
  const root = join(tmpdir(), "abelworkflow-custom-paths");
  const paths = createPaths({
    homeDir: join(root, "home"),
    packageRoot: join(root, "package"),
    agentsDir: join(root, "deployment")
  });

  for (const configure of [
    configureGrokSearchEnv,
    configureContext7Env
  ]) {
    const sentinel = new Error("stop after path capture");
    let received;

    await assert.rejects(
      configure(paths, async (input) => {
        received = input;
        throw sentinel;
      }, {}),
      (error) => error === sentinel
    );

    assert.equal(received, paths);
    assert.equal(received.homeDir, join(root, "home"));
    assert.equal(received.packageRoot, join(root, "package"));
  }
});
