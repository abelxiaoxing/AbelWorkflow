import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execute = promisify(execFile);

test("the pinned Pi SDK loads the shipped extension and registers its event handlers", async () => {
  const root = await mkdtemp(join(tmpdir(), "abelworkflow-pi-sdk-"));
  const packageJson = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  const sdkUrl = import.meta.resolve("@earendil-works/pi-coding-agent");
  const extensionsDir = fileURLToPath(new URL("../extensions", import.meta.url));
  const agentDir = join(root, "agent");
  try {
    await execute(process.execPath, ["--input-type=module", "-e", `
      import assert from "node:assert/strict";
      import { VERSION, discoverAndLoadExtensions } from ${JSON.stringify(sdkUrl)};
      assert.equal(VERSION, ${JSON.stringify(packageJson.devDependencies["@earendil-works/pi-coding-agent"])});
      const result = await discoverAndLoadExtensions(
        [${JSON.stringify(extensionsDir)}], process.cwd(), process.env.PI_CODING_AGENT_DIR
      );
      assert.deepEqual(result.errors, []);
      assert.equal(result.extensions.length, 1);
      const extension = result.extensions[0];
      assert.deepEqual([...extension.handlers.keys()].sort(), [
        "before_provider_request", "message_end", "session_before_compact"
      ]);
      for (const handlers of extension.handlers.values()) {
        assert.equal(handlers.length, 1);
        assert.equal(typeof handlers[0], "function");
      }
    `], {
      cwd: root,
      env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
      timeout: 60_000
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
