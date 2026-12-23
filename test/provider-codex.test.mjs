import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import {
  buildCodexConfigContent,
  configureCodexApi,
  deployBundledCodexAgents,
  mergeCodexAuthData,
  persistCodexConfiguration,
  resolveExistingCodexApiConfig
} from "../lib/providers/codex.mjs";

const codexTemplateConfigPath = new URL(
  "../lib/templates/codex/config-base.toml",
  import.meta.url
);

function sha256(content) {
  return createHash("sha256").update(content).digest("hex");
}

async function writeFixtureFile(root, relativePath, content) {
  const target = join(root, relativePath);
  await mkdir(join(target, ".."), { recursive: true });
  await writeFile(target, content);
  return target;
}

async function withCodexAgentFixture(run) {
  const root = await mkdtemp(join(tmpdir(), "abelworkflow-codex-agents-"));
  const paths = {
    homeDir: join(root, "home"),
    codexTemplateAgentsPath: join(root, "templates")
  };
  try {
    await mkdir(paths.codexTemplateAgentsPath, { recursive: true });
    await run({ root, paths, targetDir: join(paths.homeDir, ".codex", "agents") });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function withCodexConfigureFixture(run) {
  const root = await mkdtemp(join(tmpdir(), "abelworkflow-codex-configure-"));
  const paths = {
    homeDir: join(root, "home"),
    codexConfigPath: join(root, "home", ".codex", "config.toml"),
    codexAuthPath: join(root, "home", ".codex", "auth.json"),
    codexTemplateConfigPath,
    codexTemplateAgentsPath: join(root, "templates")
  };
  const originalConfig = `[model_providers.abelworkflow]\nname = "AbelWorkflow"\nbase_url = "https://old.example/v1"\n`;
  const originalAuth = "{\"OPENAI_API_KEY\":\"old-key\"}\n";
  const originalAgent = "old agent\n";
  try {
    await writeFixtureFile(paths.homeDir, ".codex/config.toml", originalConfig);
    await writeFixtureFile(paths.homeDir, ".codex/auth.json", originalAuth);
    await writeFixtureFile(paths.homeDir, ".codex/agents/worker.toml", originalAgent);
    await writeFixtureFile(paths.codexTemplateAgentsPath, "worker.toml", "new agent\n");
    await run({ paths, originalConfig, originalAuth, originalAgent });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function codexPromptFixture({ model = "gpt-6.1-sol" } = {}) {
  const seenPrompts = [];
  return {
    seenPrompts,
    promptApi: {
      assertNotCancelled: () => {},
      confirmOrCancel: async () => true,
      passwordOrExisting: async () => "new-key"
    },
    runtime: {
      log: { message: () => {}, step: () => {}, warn: () => {} },
      text: async (options) => {
        seenPrompts.push(options);
        if (options.message === "Codex Base URL") {
          const value = "https://new.example/v1";
          assert.equal(options.validate(value), undefined);
          return value;
        }
        if (options.message === "Codex 默认模型") {
          assert.equal(options.validate(""), "模型不能为空");
          assert.equal(options.validate("   "), "模型不能为空");
          assert.equal(options.validate(model), undefined);
          return model;
        }
        throw new Error(`Unexpected text prompt: ${options.message}`);
      }
    }
  };
}

test("Codex configure prompts for a required empty default model on fresh config and writes it", async () => {
  const root = await mkdtemp(join(tmpdir(), "abelworkflow-codex-fresh-"));
  const paths = {
    homeDir: join(root, "home"),
    codexConfigPath: join(root, "home", ".codex", "config.toml"),
    codexAuthPath: join(root, "home", ".codex", "auth.json"),
    codexTemplateConfigPath,
    codexTemplateAgentsPath: fileURLToPath(new URL("../lib/templates/codex/agents", import.meta.url))
  };
  try {
    const { promptApi, runtime, seenPrompts } = codexPromptFixture({ model: "gpt-user-choice" });
    await configureCodexApi(paths, promptApi, {}, runtime);

    const modelPrompt = seenPrompts.find((entry) => entry.message === "Codex 默认模型");
    assert.ok(modelPrompt);
    assert.equal(modelPrompt.initialValue, undefined);

    const writtenConfig = await readFile(paths.codexConfigPath, "utf8");
    assert.match(writtenConfig, /^model = "gpt-user-choice"$/mu);
    const deployedWorker = await readFile(join(paths.homeDir, ".codex", "agents", "worker.toml"), "utf8");
    assert.doesNotMatch(deployedWorker, /^\s*model\s*=/mu);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Codex configure prefills existing model and updates it when changed", async () => {
  await withCodexConfigureFixture(async ({ paths }) => {
    await writeFixtureFile(
      paths.homeDir,
      ".codex/config.toml",
      `model = "old-default"\n[model_providers.abelworkflow]\nname = "AbelWorkflow"\nbase_url = "https://old.example/v1"\n`
    );
    const { promptApi, runtime, seenPrompts } = codexPromptFixture({ model: "new-default" });
    await configureCodexApi(paths, promptApi, {}, runtime);

    const modelPrompt = seenPrompts.find((entry) => entry.message === "Codex 默认模型");
    assert.equal(modelPrompt.initialValue, "old-default");
    assert.match(await readFile(paths.codexConfigPath, "utf8"), /^model = "new-default"$/mu);
  });
});

test("Codex guard failure after prompts prevents configuration and agent mutations", async () => {
  await withCodexConfigureFixture(async ({ paths, originalConfig, originalAuth, originalAgent }) => {
    const { promptApi, runtime } = codexPromptFixture();
    let guardCalls = 0;

    await assert.rejects(configureCodexApi(paths, promptApi, {
      guard: async () => {
        guardCalls += 1;
        throw new Error("deployment root changed");
      },
      managedCodexAgentFiles: { "worker.toml": sha256(originalAgent) }
    }, runtime), /deployment root changed/u);

    assert.equal(guardCalls, 1);
    assert.equal(await readFile(paths.codexConfigPath, "utf8"), originalConfig);
    assert.equal(await readFile(paths.codexAuthPath, "utf8"), originalAuth);
    assert.equal(
      await readFile(join(paths.homeDir, ".codex", "agents", "worker.toml"), "utf8"),
      originalAgent
    );
  });
});

test("Codex checks the guard again after persistence and before agent deployment", async () => {
  await withCodexConfigureFixture(async ({ paths, originalAgent }) => {
    const { promptApi, runtime } = codexPromptFixture();
    let guardCalls = 0;

    await assert.rejects(configureCodexApi(paths, promptApi, {
      guard: async () => {
        guardCalls += 1;
        if (guardCalls === 2) throw new Error("deployment root changed");
      },
      managedCodexAgentFiles: { "worker.toml": sha256(originalAgent) }
    }, runtime), /deployment root changed/u);

    assert.equal(guardCalls, 2);
    const updatedConfig = await readFile(paths.codexConfigPath, "utf8");
    assert.match(updatedConfig, /base_url = "https:\/\/new\.example\/v1"/u);
    assert.match(updatedConfig, /^model = "gpt-6\.1-sol"$/mu);
    assert.deepEqual(JSON.parse(await readFile(paths.codexAuthPath, "utf8")), {
      OPENAI_API_KEY: "new-key",
      auth_mode: "apikey"
    });
    assert.equal(
      await readFile(join(paths.homeDir, ".codex", "agents", "worker.toml"), "utf8"),
      originalAgent
    );
  });
});

test("Codex API key mode removes previously stored login credentials", () => {
  const auth = {
    auth_mode: "chatgpt",
    OPENAI_API_KEY: "old-managed",
    OLD_ABEL_KEY: "old-managed",
    USER_API_KEY: "user-owned",
    tokens: { access_token: "keep-token" },
    providers: { custom: { token: "keep-provider" } },
    unknown: { nested: true }
  };
  const next = mergeCodexAuthData(auth, "new-secret");

  assert.deepEqual(next, {
    auth_mode: "apikey",
    OPENAI_API_KEY: "new-secret"
  });
  assert.deepEqual(auth.tokens, { access_token: "keep-token" });
});

test("Codex auth clearing removes only OPENAI_API_KEY", () => {
  const next = mergeCodexAuthData({
    OPENAI_API_KEY: "old-managed",
    STALE_BUT_UNRECORDED: "keep"
  }, undefined);

  assert.deepEqual(next, { STALE_BUT_UNRECORDED: "keep" });
});

test("Codex auth clearing removes only the current API key state", () => {
  const next = mergeCodexAuthData({
    auth_mode: "apikey",
    OPENAI_API_KEY: "old-managed",
    tokens: { access_token: "keep-token" }
  }, undefined);

  assert.deepEqual(next, { tokens: { access_token: "keep-token" } });
});

test("Codex auth refuses a structured OPENAI_API_KEY", () => {
  const auth = { OPENAI_API_KEY: { userOwned: true }, KEEP: "value" };
  assert.throws(
    () => mergeCodexAuthData(auth, "new-secret"),
    /conflicts with structured Codex auth state/iu
  );
  assert.deepEqual(auth, { OPENAI_API_KEY: { userOwned: true }, KEEP: "value" });
});

test("Codex always reads OPENAI_API_KEY from the dedicated provider", () => {
  const existing = resolveExistingCodexApiConfig(`model_provider = "custom"

[model_providers.custom]
env_key = "CUSTOM_API_KEY"

[model_providers.abelworkflow]
name = "AbelWorkflow"
base_url = "https://abel.example/v1"
`, {
    CUSTOM_API_KEY: "legacy-secret",
    OPENAI_API_KEY: "openai-secret"
  });

  assert.equal(existing.envKey, "OPENAI_API_KEY");
  assert.equal(existing.apiKey, "openai-secret");
  assert.equal(existing.providerId, "abelworkflow");
  assert.equal(existing.baseUrl, "https://abel.example/v1");
});

test("Codex ignores the active OpenAI provider when its dedicated provider is missing", () => {
  const existing = resolveExistingCodexApiConfig(`model_provider = "openai"

[model_providers.openai]
name = "OpenAI"
base_url = "https://api.openai.com/v1"
`, {
    OPENAI_API_KEY: "openai-secret"
  });

  assert.equal(existing.envKey, "OPENAI_API_KEY");
  assert.equal(existing.apiKey, "openai-secret");
  assert.equal(existing.providerId, "abelworkflow");
  assert.equal(existing.providerName, "abelworkflow");
  assert.equal(existing.baseUrl, "https://api.openai.com/v1");
});

test("Codex agent deployment does not update an unowned published template", async () => {
  await withCodexAgentFixture(async ({ paths, targetDir }) => {
    const source = await readFile(
      new URL("../lib/templates/codex/agents/reviewer.toml", import.meta.url),
      "utf8"
    );
    const published = `${source}\n# previously published variant\n`;
    await writeFixtureFile(paths.codexTemplateAgentsPath, "reviewer.toml", source);
    const target = await writeFixtureFile(targetDir, "reviewer.toml", published);

    const result = await deployBundledCodexAgents(paths);

    assert.deepEqual(result.updated, []);
    assert.deepEqual(result.conflicts, [target]);
    assert.equal(await readFile(target, "utf8"), published);
    assert.equal(result.managedFiles["reviewer.toml"], undefined);
  });
});

test("Codex agent deployment creates missing files, updates owned files, and records exact hashes", async () => {
  await withCodexAgentFixture(async ({ paths, targetDir }) => {
    await writeFixtureFile(paths.codexTemplateAgentsPath, "created.toml", "created source\n");
    await writeFixtureFile(paths.codexTemplateAgentsPath, "same.toml", "same source\n");
    await writeFixtureFile(paths.codexTemplateAgentsPath, "updated.toml", "updated source\n");
    await writeFixtureFile(targetDir, "same.toml", "same source\n");
    await writeFixtureFile(targetDir, "updated.toml", "previous source\n");

    const result = await deployBundledCodexAgents(paths, {
      "updated.toml": sha256("previous source\n")
    });

    assert.deepEqual(result, {
      managedFiles: {
        "created.toml": sha256("created source\n"),
        "same.toml": sha256("same source\n"),
        "updated.toml": sha256("updated source\n")
      },
      created: [join(targetDir, "created.toml")],
      updated: [join(targetDir, "updated.toml")],
      unchanged: [join(targetDir, "same.toml")],
      conflicts: []
    });
    assert.equal(await readFile(join(targetDir, "updated.toml"), "utf8"), "updated source\n");
  });
});

test("Codex agent deployment retains ownership when a managed template is user-modified", async () => {
  await withCodexAgentFixture(async ({ paths, targetDir }) => {
    await writeFixtureFile(paths.codexTemplateAgentsPath, "modified.toml", "new source\n");
    await writeFixtureFile(targetDir, "modified.toml", "user edit\n");

    const result = await deployBundledCodexAgents(paths, {
      "modified.toml": sha256("previous source\n")
    });

    assert.deepEqual(result.managedFiles, {
      "modified.toml": sha256("previous source\n")
    });
    assert.deepEqual(result.conflicts, [join(targetDir, "modified.toml")]);
    assert.equal(await readFile(join(targetDir, "modified.toml"), "utf8"), "user edit\n");
    assert.deepEqual(await readdir(targetDir), ["modified.toml"]);
  });
});

test("Codex agent deployment leaves an unknown same-name file unowned", async () => {
  await withCodexAgentFixture(async ({ paths, targetDir }) => {
    await writeFixtureFile(paths.codexTemplateAgentsPath, "unknown.toml", "bundled source\n");
    await writeFixtureFile(targetDir, "unknown.toml", "user file\n");

    const result = await deployBundledCodexAgents(paths);

    assert.deepEqual(result.managedFiles, {});
    assert.deepEqual(result.conflicts, [join(targetDir, "unknown.toml")]);
    assert.equal(await readFile(join(targetDir, "unknown.toml"), "utf8"), "user file\n");
    assert.deepEqual(await readdir(targetDir), ["unknown.toml"]);
  });
});

test("Codex agent deployment deletes a removed template only when its recorded hash still matches", async () => {
  await withCodexAgentFixture(async ({ paths, targetDir }) => {
    const target = await writeFixtureFile(targetDir, "removed.toml", "old source\n");

    const result = await deployBundledCodexAgents(paths, {
      "removed.toml": sha256("old source\n")
    });

    assert.deepEqual(result, {
      managedFiles: {},
      created: [],
      updated: [],
      unchanged: [],
      conflicts: []
    });
    await assert.rejects(readFile(target, "utf8"), (error) => error.code === "ENOENT");
  });
});

test("Codex agent deployment preserves ownership for a user-modified removed template", async () => {
  await withCodexAgentFixture(async ({ paths, targetDir }) => {
    const target = await writeFixtureFile(targetDir, "removed.toml", "user edit\n");
    const previousHash = sha256("old source\n");

    const result = await deployBundledCodexAgents(paths, {
      "removed.toml": previousHash
    });

    assert.deepEqual(result, {
      managedFiles: { "removed.toml": previousHash },
      created: [],
      updated: [],
      unchanged: [],
      conflicts: [target]
    });
    assert.equal(await readFile(target, "utf8"), "user edit\n");
  });
});

test("Codex agent deployment preserves ownership for a non-regular removed template", async () => {
  await withCodexAgentFixture(async ({ paths, targetDir }) => {
    const target = join(targetDir, "removed.toml");
    const previousHash = sha256("old source\n");
    await mkdir(target, { recursive: true });

    const result = await deployBundledCodexAgents(paths, {
      "removed.toml": previousHash
    });

    assert.deepEqual(result.managedFiles, { "removed.toml": previousHash });
    assert.deepEqual(result.conflicts, [target]);
    assert.equal((await lstat(target)).isDirectory(), true);
  });
});

test("Codex agent deployment rejects unsafe agents containers before writing", async (t) => {
  await t.test("ancestor directory symlink before create", async () => {
    await withCodexAgentFixture(async ({ root, paths }) => {
      const externalDir = join(root, "external-codex");
      await mkdir(paths.homeDir, { recursive: true });
      await mkdir(externalDir);
      await symlink(
        externalDir,
        join(paths.homeDir, ".codex"),
        process.platform === "win32" ? "junction" : "dir"
      );
      await writeFixtureFile(paths.codexTemplateAgentsPath, "worker.toml", "bundled\n");

      await assert.rejects(
        deployBundledCodexAgents(paths),
        /Codex agent ancestor conflict/u
      );
      assert.deepEqual(await readdir(externalDir), []);
    });
  });

  await t.test("ancestor directory symlink before stale deletion", async () => {
    await withCodexAgentFixture(async ({ root, paths }) => {
      const externalDir = join(root, "external-codex");
      const externalTarget = await writeFixtureFile(externalDir, "agents/removed.toml", "old source\n");
      await mkdir(paths.homeDir, { recursive: true });
      await symlink(
        externalDir,
        join(paths.homeDir, ".codex"),
        process.platform === "win32" ? "junction" : "dir"
      );

      await assert.rejects(
        deployBundledCodexAgents(paths, {
          "removed.toml": sha256("old source\n")
        }),
        /Codex agent ancestor conflict/u
      );
      assert.equal(await readFile(externalTarget, "utf8"), "old source\n");
    });
  });

  await t.test("non-directory ancestor", async () => {
    await withCodexAgentFixture(async ({ paths }) => {
      await writeFixtureFile(paths.homeDir, ".codex", "user data\n");
      await writeFixtureFile(paths.codexTemplateAgentsPath, "worker.toml", "bundled\n");

      await assert.rejects(
        deployBundledCodexAgents(paths),
        /Codex agent ancestor conflict/u
      );
      assert.equal(await readFile(join(paths.homeDir, ".codex"), "utf8"), "user data\n");
    });
  });

  await t.test("directory symlink", async () => {
    await withCodexAgentFixture(async ({ root, paths, targetDir }) => {
      const externalDir = join(root, "external-agents");
      await mkdir(join(targetDir, ".."), { recursive: true });
      await mkdir(externalDir);
      await symlink(
        externalDir,
        targetDir,
        process.platform === "win32" ? "junction" : "dir"
      );
      await writeFixtureFile(paths.codexTemplateAgentsPath, "worker.toml", "bundled\n");

      await assert.rejects(
        deployBundledCodexAgents(paths),
        /Codex agent container conflict/u
      );
      assert.deepEqual(await readdir(externalDir), []);
    });
  });

  await t.test("non-directory", async () => {
    await withCodexAgentFixture(async ({ paths, targetDir }) => {
      await writeFixtureFile(paths.homeDir, ".codex/agents", "user data\n");
      await writeFixtureFile(paths.codexTemplateAgentsPath, "worker.toml", "bundled\n");

      await assert.rejects(
        deployBundledCodexAgents(paths),
        /Codex agent container conflict/u
      );
      assert.equal(await readFile(targetDir, "utf8"), "user data\n");
    });
  });

  await t.test("ordinary directories", async () => {
    await withCodexAgentFixture(async ({ paths, targetDir }) => {
      await mkdir(targetDir, { recursive: true });
      await writeFixtureFile(paths.codexTemplateAgentsPath, "worker.toml", "bundled\n");

      const result = await deployBundledCodexAgents(paths);

      assert.deepEqual(result.created, [join(targetDir, "worker.toml")]);
      assert.equal(await readFile(join(targetDir, "worker.toml"), "utf8"), "bundled\n");
    });
  });
});

test("Codex persistence uses content-aware config writes and sensitive auth writes", {
  skip: process.platform === "win32"
}, async () => {
  const root = await mkdtemp(join(tmpdir(), "abelworkflow-provider-codex-"));
  const paths = {
    homeDir: root,
    codexConfigPath: join(root, ".codex", "config.toml"),
    codexAuthPath: join(root, ".codex", "auth.json"),
    codexTemplateConfigPath
  };
  await mkdir(join(root, ".codex"), { recursive: true });
  await writeFile(paths.codexConfigPath, "# keep\nmodel = \"gpt-test\"\n");
  await writeFile(paths.codexAuthPath, "{\"UNKNOWN\":\"keep\"}\n", { mode: 0o644 });
  await chmod(paths.codexAuthPath, 0o644);

  try {
    await persistCodexConfiguration(paths, {
      baseUrl: "https://relay.example/v1",
      apiKey: undefined
    });
    const firstStat = await stat(paths.codexConfigPath);
    const filesAfterFirstWrite = (await readdir(join(root, ".codex"))).sort();
    await new Promise((resolve) => setTimeout(resolve, 20));
    await persistCodexConfiguration(paths, {
      baseUrl: "https://relay.example/v1",
      apiKey: undefined
    });
    const secondStat = await stat(paths.codexConfigPath);

    assert.equal(firstStat.mtimeMs, secondStat.mtimeMs);
    assert.equal((await stat(paths.codexAuthPath)).mode & 0o777, 0o600);
    assert.match(await readFile(paths.codexConfigPath, "utf8"), /^# keep$/mu);
    assert.deepEqual((await readdir(join(root, ".codex"))).sort(), filesAfterFirstWrite);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Codex transaction restores config when the auth write fails", async () => {
  const root = await mkdtemp(join(tmpdir(), "abelworkflow-provider-codex-rollback-"));
  const paths = {
    homeDir: root,
    codexConfigPath: join(root, ".codex", "config.toml"),
    codexAuthPath: join(root, ".codex", "auth.json"),
    codexTemplateConfigPath
  };
  await mkdir(join(root, ".codex"));
  const originalConfig = "# original\nmodel = \"gpt-test\"\n";
  const originalAuth = "{\"OPENAI_API_KEY\":\"old\"}\n";
  await writeFile(paths.codexConfigPath, originalConfig);
  await writeFile(paths.codexAuthPath, originalAuth, { mode: 0o600 });
  try {
    await assert.rejects(persistCodexConfiguration(paths, {
      baseUrl: "https://relay.example/v1",
      apiKey: "new"
    }, {
      writeAuth: async () => {
        throw new Error("simulated auth failure");
      }
    }), /simulated auth failure/u);
    assert.equal(await readFile(paths.codexConfigPath, "utf8"), originalConfig);
    assert.equal(await readFile(paths.codexAuthPath, "utf8"), originalAuth);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Codex rejects non-object auth without overwriting config", async () => {
  const root = await mkdtemp(join(tmpdir(), "abelworkflow-provider-codex-invalid-"));
  const paths = {
    homeDir: root,
    codexConfigPath: join(root, ".codex", "config.toml"),
    codexAuthPath: join(root, ".codex", "auth.json"),
    codexTemplateConfigPath
  };
  await mkdir(join(root, ".codex"));
  await writeFile(paths.codexConfigPath, "model = \"keep\"\n");
  await writeFile(paths.codexAuthPath, "[]\n", { mode: 0o600 });
  try {
    await assert.rejects(persistCodexConfiguration(paths, {
      baseUrl: "https://relay.example/v1",
      apiKey: "new"
    }), /Codex auth must contain a JSON object/u);
    assert.equal(await readFile(paths.codexConfigPath, "utf8"), "model = \"keep\"\n");
    assert.equal(await readFile(paths.codexAuthPath, "utf8"), "[]\n");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
