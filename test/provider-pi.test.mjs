import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readJsoncFileSafe } from "../lib/config/store.mjs";

import {
  buildPiAuthConfig,
  buildPiModelsConfig,
  buildPiSettingsConfig,
  configurePiApi,
  persistPiConfiguration,
  readExistingPiConfiguration,
  resolveExistingPiApiConfig
} from "../lib/providers/pi.mjs";

test("Pi Responses models config follows the required provider and model capabilities", () => {
  const current = {
    schemaVersion: 7,
    providers: {
      other: { apiKey: "other-key", custom: { keep: true } },
      abelworkflow: {
        apiKey: "legacy-key",
        customProviderField: "keep",
        compat: { supportsUsageInStreaming: false },
        models: [{
          id: "existing",
          name: "Existing",
          reasoning: false,
          input: ["text"],
          contextWindow: 1000,
          maxTokens: 2000,
          baseUrl: "https://model.example/v1",
          api: "openai-completions",
          customModelField: "keep"
        }]
      }
    }
  };

  const next = buildPiModelsConfig(current, {
    baseUrl: "https://relay.example/v1",
    api: "openai-responses",
    apiKey: "relay-key",
    modelIds: ["existing", "new-model"]
  });

  assert.deepEqual(next.providers.other, current.providers.other);
  assert.equal(next.schemaVersion, 7);
  assert.deepEqual(next.providers.abelworkflow, {
    baseUrl: "https://relay.example/v1",
    api: "openai-responses",
    apiKey: "relay-key",
    compat: { supportsDeveloperRole: false },
    models: [
      {
        id: "existing",
        name: "Existing",
        reasoning: true,
        input: ["text", "image"],
        thinkingLevelMap: {
          off: null,
          minimal: "low",
          low: null,
          medium: null,
          high: null,
          xhigh: "xhigh",
          max: "max"
        },
        contextWindow: 262144,
        maxTokens: 131072
      },
      {
        id: "new-model",
        name: "new-model",
        reasoning: true,
        input: ["text", "image"],
        thinkingLevelMap: {
          off: null,
          minimal: "low",
          low: null,
          medium: null,
          high: null,
          xhigh: "xhigh",
          max: "max"
        },
        contextWindow: 262144,
        maxTokens: 131072
      }
    ]
  });
});

test("Pi Chat Completions models config includes provider compatibility and model capabilities", () => {
  assert.deepEqual(buildPiModelsConfig({}, {
    baseUrl: "https://relay.example/v1",
    api: "openai-completions",
    apiKey: "relay-key",
    modelIds: ["model"]
  }).providers.abelworkflow, {
    baseUrl: "https://relay.example/v1",
    api: "openai-completions",
    compat: { supportsDeveloperRole: false },
    models: [{
      id: "model",
      name: "model",
      reasoning: true,
      input: ["text", "image"],
      contextWindow: 262144,
      maxTokens: 64000
    }]
  });
});

test("Pi auth and settings update only managed values", () => {
  const auth = {
    other: { type: "oauth", access: "keep" },
    abelworkflow: { type: "api_key", key: "old", env: { HTTPS_PROXY: "keep" } }
  };
  const settings = {
    theme: "custom",
    defaultThinkingLevel: "minimal",
    enableSkillCommands: false
  };

  assert.deepEqual(buildPiAuthConfig(auth, "new-key"), {
    other: auth.other,
    abelworkflow: { type: "api_key", key: "new-key", env: { HTTPS_PROXY: "keep" } }
  });
  assert.deepEqual(buildPiSettingsConfig(settings, "new-model"), {
    ...settings,
    defaultProvider: "abelworkflow",
    defaultModel: "new-model",
    defaultThinkingLevel: "xhigh"
  });
  assert.deepEqual(buildPiAuthConfig(auth, undefined), { other: auth.other });
});

test("Pi config builders reject non-object JSON roots", () => {
  for (const invalid of [null, [], "text", 42]) {
    assert.throws(() => buildPiModelsConfig(invalid, {
      baseUrl: "https://relay.example/v1",
      api: "openai-responses",
      modelIds: ["model"]
    }), /Pi models must contain a JSON object/u);
    assert.throws(() => buildPiAuthConfig(invalid, "key"), /Pi auth must contain a JSON object/u);
    assert.throws(() => buildPiSettingsConfig(invalid, "model"), /Pi settings must contain a JSON object/u);
  }
});

test("Pi existing config reads only the dedicated provider", () => {
  const config = resolveExistingPiApiConfig({
    providers: {
      other: { baseUrl: "https://other.example/v1", models: [{ id: "other-model" }] },
      abelworkflow: {
        baseUrl: "https://relay.example/v1",
        api: "openai-responses",
        models: [{ id: "model-a" }, { id: "model-b" }]
      }
    }
  }, {
    defaultProvider: "other",
    defaultModel: "other-model"
  }, {
    other: { type: "api_key", key: "other-key" },
    abelworkflow: { type: "api_key", key: "managed-key" }
  });

  assert.deepEqual(config, {
    baseUrl: "https://relay.example/v1",
    api: "openai-responses",
    apiKey: "managed-key",
    modelIds: ["model-a", "model-b"],
    defaultModel: "model-a"
  });
});

test("configurePiApi deploys Extensions before creating only abelworkflow", async () => {
  const root = await mkdtemp(join(tmpdir(), "abelworkflow-provider-pi-"));
  const agentDir = join(root, ".pi", "agent");
  const paths = {
    homeDir: root,
    piAuthPath: join(agentDir, "auth.json"),
    piModelsPath: join(agentDir, "models.json"),
    piSettingsPath: join(agentDir, "settings.json")
  };
  const answers = ["https://relay.example/v1/responses", "model-a,model-b", "model-b"];
  let extensionsPresent = false;

  try {
    await configurePiApi(paths, async (inputPaths, continuation) => {
      assert.equal(inputPaths, paths);
      extensionsPresent = true;
      return continuation(async () => {});
    }, {
      assertNotCancelled: () => {},
      passwordOrExisting: async () => "relay-key",
      selectOrCancel: async () => assert.fail("endpoint should infer the API")
    }, {
      text: async (options) => {
        const answer = answers.shift();
        assert.equal(options.validate(answer), undefined);
        return answer;
      }
    });

    assert.equal(extensionsPresent, true);
    assert.deepEqual(JSON.parse(await readFile(paths.piAuthPath, "utf8")), {
      abelworkflow: { type: "api_key", key: "relay-key" }
    });
    assert.deepEqual(JSON.parse(await readFile(paths.piSettingsPath, "utf8")), {
      defaultProvider: "abelworkflow",
      defaultModel: "model-b",
      defaultThinkingLevel: "xhigh"
    });
    assert.deepEqual(JSON.parse(await readFile(paths.piModelsPath, "utf8")), {
      providers: {
        abelworkflow: {
          baseUrl: "https://relay.example/v1",
          api: "openai-responses",
          apiKey: "relay-key",
          compat: { supportsDeveloperRole: false },
          models: [
            {
              id: "model-a",
              name: "model-a",
              reasoning: true,
              input: ["text", "image"],
              thinkingLevelMap: {
                off: null,
                minimal: "low",
                low: null,
                medium: null,
                high: null,
                xhigh: "xhigh",
                max: "max"
              },
              contextWindow: 262144,
              maxTokens: 131072
            },
            {
              id: "model-b",
              name: "model-b",
              reasoning: true,
              input: ["text", "image"],
              thinkingLevelMap: {
                off: null,
                minimal: "low",
                low: null,
                medium: null,
                high: null,
                xhigh: "xhigh",
                max: "max"
              },
              contextWindow: 262144,
              maxTokens: 131072
            }
          ]
        }
      }
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("configurePiApi does not write configuration after its deployment guard expires", async () => {
  const root = await mkdtemp(join(tmpdir(), "abelworkflow-provider-pi-guard-"));
  const agentDir = join(root, ".pi", "agent");
  const paths = {
    homeDir: root,
    piAuthPath: join(agentDir, "auth.json"),
    piModelsPath: join(agentDir, "models.json"),
    piSettingsPath: join(agentDir, "settings.json")
  };
  const answers = ["https://relay.example/v1/responses", "model", "model"];
  let guardCalls = 0;

  try {
    await assert.rejects(configurePiApi(paths, async (_paths, continuation) => continuation(async () => {
      guardCalls += 1;
      if (guardCalls > 1) throw new Error("Deployment root changed");
    }), {
      assertNotCancelled: () => {},
      passwordOrExisting: async () => "relay-key",
      selectOrCancel: async () => assert.fail("endpoint should infer the API")
    }, {
      text: async ({ validate }) => {
        const answer = answers.shift();
        assert.equal(validate(answer), undefined);
        return answer;
      }
    }), /Deployment root changed/u);

    for (const path of [paths.piAuthPath, paths.piModelsPath, paths.piSettingsPath]) {
      await assert.rejects(readFile(path), (error) => error.code === "ENOENT");
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Pi reads auth before models and settings", async () => {
  const readCalls = [];
  const paths = { piAuthPath: "auth.json", piModelsPath: "models.json", piSettingsPath: "settings.json" };
  await readExistingPiConfiguration(paths, {
    readAuth: async (path) => (readCalls.push(path), {}),
    readModels: async (path) => (readCalls.push(path), {}),
    readSettings: async (path) => (readCalls.push(path), {})
  });
  assert.deepEqual(readCalls, ["auth.json", "models.json", "settings.json"]);

});

test("Pi transaction restores auth when a later models write fails", async () => {
  const root = await mkdtemp(join(tmpdir(), "abelworkflow-provider-pi-failure-"));
  const agentDir = join(root, ".pi", "agent");
  const paths = {
    homeDir: root,
    piAuthPath: join(agentDir, "auth.json"),
    piModelsPath: join(agentDir, "models.json"),
    piSettingsPath: join(agentDir, "settings.json")
  };
  await mkdir(agentDir, { recursive: true });
  const originalAuth = "{\"abelworkflow\":{\"type\":\"api_key\",\"key\":\"old-key\"}}\n";
  const originalModels = "{\n  // preserve\n  \"providers\": {}\n}\n";
  const originalSettings = "{\"theme\":\"keep\"}\n";
  await writeFile(paths.piAuthPath, originalAuth, { mode: 0o600 });
  await writeFile(paths.piModelsPath, originalModels, { mode: 0o600 });
  await writeFile(paths.piSettingsPath, originalSettings);

  try {
    await assert.rejects(persistPiConfiguration(paths, {
      apiKey: "new-key",
      baseUrl: "https://relay.example/v1",
      api: "openai-responses",
      modelIds: ["model"],
      defaultModel: "model"
    }, {
      writeModels: async () => {
        throw new Error("simulated models failure");
      }
    }), /simulated models failure/u);
    assert.equal(await readFile(paths.piAuthPath, "utf8"), originalAuth);
    assert.equal(await readFile(paths.piModelsPath, "utf8"), originalModels);
    assert.equal(await readFile(paths.piSettingsPath, "utf8"), originalSettings);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Pi models update preserves unrelated JSONC comments and literals", async () => {
  const root = await mkdtemp(join(tmpdir(), "abelworkflow-provider-pi-jsonc-"));
  const agentDir = join(root, ".pi", "agent");
  const paths = {
    homeDir: root,
    piAuthPath: join(agentDir, "auth.json"),
    piModelsPath: join(agentDir, "models.json"),
    piSettingsPath: join(agentDir, "settings.json")
  };
  await mkdir(agentDir, { recursive: true });
  const models = `{
  // top-level note
  "schemaVersion": 7,
  "providers": {
    // user provider note
    "other": { "custom": 123, },
    "abelworkflow": { "baseUrl": "https://old.example/v1", "models": [], },
  },
}
`;
  await writeFile(paths.piAuthPath, "{}\n", { mode: 0o600 });
  await writeFile(paths.piModelsPath, models, { mode: 0o600 });
  await writeFile(paths.piSettingsPath, "{}\n");
  try {
    await persistPiConfiguration(paths, {
      apiKey: "key",
      baseUrl: "https://relay.example/v1",
      api: "openai-responses",
      modelIds: ["model"],
      defaultModel: "model"
    });
    const updated = await readFile(paths.piModelsPath, "utf8");
    assert.match(updated, /\/\/ top-level note/u);
    assert.match(updated, /\/\/ user provider note/u);
    assert.match(updated, /"other": \{ "custom": 123, \}/u);
    assert.equal((await readJsoncFileSafe(paths.piModelsPath)).providers.abelworkflow.models[0].id, "model");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Pi JSONC patch handles comments immediately after scalar values", async () => {
  const root = await mkdtemp(join(tmpdir(), "abelworkflow-provider-pi-adjacent-comment-"));
  const agentDir = join(root, ".pi", "agent");
  const paths = {
    homeDir: root,
    piAuthPath: join(agentDir, "auth.json"),
    piModelsPath: join(agentDir, "models.json"),
    piSettingsPath: join(agentDir, "settings.json")
  };
  await mkdir(agentDir, { recursive: true });
  await writeFile(paths.piAuthPath, "{}\n", { mode: 0o600 });
  await writeFile(paths.piModelsPath, `{
  "providers": {
    "block-commented": true/* keep block comment */,
    "line-commented": 1// keep line comment
  }
}
`, { mode: 0o600 });
  await writeFile(paths.piSettingsPath, "{}\n");
  try {
    await persistPiConfiguration(paths, {
      apiKey: "key",
      baseUrl: "https://relay.example/v1",
      api: "openai-responses",
      modelIds: ["model"],
      defaultModel: "model"
    });
    const content = await readFile(paths.piModelsPath, "utf8");
    assert.match(content, /1,\/\/ keep line comment/u);
    assert.match(content, /true\/\* keep block comment \*\//u);
    assert.equal((await readJsoncFileSafe(paths.piModelsPath)).providers.abelworkflow.models[0].id, "model");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Pi rejects duplicate managed JSONC keys before any transaction write", async () => {
  for (const [name, models] of [
    ["root providers", `{"providers":{},"providers":{}}\n`],
    ["managed provider", `{"providers":{"abelworkflow":{},"abelworkflow":{}}}\n`]
  ]) {
    const root = await mkdtemp(join(tmpdir(), "abelworkflow-provider-pi-duplicate-"));
    const agentDir = join(root, ".pi", "agent");
    const paths = {
      homeDir: root,
      piAuthPath: join(agentDir, "auth.json"),
      piModelsPath: join(agentDir, "models.json"),
      piSettingsPath: join(agentDir, "settings.json")
    };
    await mkdir(agentDir, { recursive: true });
    await writeFile(paths.piAuthPath, "{}\n", { mode: 0o600 });
    await writeFile(paths.piModelsPath, models, { mode: 0o600 });
    await writeFile(paths.piSettingsPath, "{}\n");
    let authWrites = 0;
    try {
      await assert.rejects(persistPiConfiguration(paths, {
        apiKey: "key",
        baseUrl: "https://relay.example/v1",
        api: "openai-responses",
        modelIds: ["model"],
        defaultModel: "model"
      }, {
        writeAuth: async () => { authWrites += 1; }
      }), /Duplicate Pi .*providers/u, name);
      assert.equal(authWrites, 0, name);
      assert.equal(await readFile(paths.piModelsPath, "utf8"), models, name);
      assert.equal(await readFile(paths.piAuthPath, "utf8"), "{}\n", name);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});
