import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createPiActions } from "../lib/cli/pi.mjs";
import { promptPiConfiguration } from "../lib/providers/pi.mjs";

function configurePi(paths, withExtensionsPresent, promptApi, runtime) {
  return createPiActions(paths, withExtensionsPresent, {
    installCadence: runtime.installCadence,
    promptConfiguration: () => promptPiConfiguration(paths, promptApi, runtime)
  }).configure();
}

test("configurePi deploys Extensions and saves API settings without installing Cadence", async () => {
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
    await mkdir(agentDir, { recursive: true });
    await writeFile(paths.piSettingsPath, JSON.stringify({ packages: ["npm:@abelxiaoxing/cadence"] }));
    await configurePi(paths, async (inputPaths, continuation) => {
      assert.equal(inputPaths, paths);
      extensionsPresent = true;
      return continuation(async () => {});
    }, {
      assertNotCancelled: () => {},
      passwordOrExisting: async () => "relay-key",
      selectOrCancel: async () => assert.fail("endpoint should infer the API")
    }, {
      installCadence: async () => assert.fail("API configuration must not invoke Pi or the network"),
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
      packages: ["npm:@abelxiaoxing/cadence"],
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

for (const failedGuard of [1, 2]) {
  test(`configurePi does not write configuration after guard ${failedGuard} fails`, async () => {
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
      await assert.rejects(configurePi(paths, async (_paths, continuation) => continuation(async () => {
        guardCalls += 1;
        if (guardCalls === failedGuard) {
          throw new Error("Deployment root changed");
        }
      }), {
        assertNotCancelled: () => {},
        passwordOrExisting: async () => "relay-key",
        selectOrCancel: async () => assert.fail("endpoint should infer the API")
      }, {
        installCadence: async () => assert.fail("Cadence must not run"),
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
}

test("Pi actions skip Cadence after a declined or failed CLI installation", async () => {
  for (const failure of [false, true]) {
    const actions = createPiActions({}, undefined, {
      installCli: async () => {
        if (failure) throw new Error("CLI failed");
        return false;
      },
      installCadence: async () => assert.fail("Cadence must not run")
    });
    if (failure) await assert.rejects(actions.install(), /CLI failed/u);
    else await actions.install();
  }
});

test("cancelled Pi configuration does not install Cadence or persist settings", async () => {
  const actions = createPiActions({}, async (_paths, continuation) => continuation(async () => {}), {
    promptConfiguration: async () => { throw new Error("cancelled"); },
    installCadence: async () => assert.fail("Cadence must not run"),
    persistConfiguration: async () => assert.fail("settings must not be written")
  });
  await assert.rejects(actions.configure(), /cancelled/u);
});

test("automatic Cadence failure does not block configuration and can be retried independently", async () => {
  const events = [];
  let attempts = 0;
  const intent = { defaultModel: "model" };
  const actions = createPiActions({}, async (_paths, continuation) => continuation(async () => {}), {
    warn: (message) => { assert.match(message, /cadence failed/u); events.push("warning"); },
    success: () => events.push("success"),
    installCli: async () => { events.push("cli"); return true; },
    installCadence: async () => {
      events.push("cadence");
      if (++attempts === 1) throw new Error("cadence failed");
    },
    promptConfiguration: async () => { events.push("prompt"); return intent; },
    persistConfiguration: async (value) => { assert.equal(value, intent); events.push("persist"); }
  });
  assert.deepEqual(await actions.install(), { cadenceFailed: true });
  await actions.configure();
  await actions.configure();
  await actions.cadence();
  assert.deepEqual(events, ["cli", "cadence", "warning", "prompt", "persist", "prompt", "persist", "cadence", "success"]);
});

test("standalone Cadence installation reports failure without installing the CLI or writing API settings", async () => {
  const actions = createPiActions({}, undefined, {
    installCli: async () => assert.fail("CLI must not be reinstalled"),
    installCadence: async () => { throw new Error("cadence failed"); },
    persistConfiguration: async () => assert.fail("settings must not be written"),
    success: () => assert.fail("failure must not be reported as success")
  });
  await assert.rejects(actions.cadence(), /cadence failed/u);
});
