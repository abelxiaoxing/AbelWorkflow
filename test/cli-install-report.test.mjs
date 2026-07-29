import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { assertNoInstallConflicts, main, presentInstallReport } from "../lib/cli/main.mjs";

function captureOutput() {
  const messages = [];
  const warnings = [];
  return {
    messages,
    warnings,
    output: {
      message: (value) => messages.push(value),
      warn: (value) => warnings.push(value)
    }
  };
}

test("install report presenter lists conflicts and non-conflict preserved paths once", () => {
  const { messages, warnings, output } = captureOutput();
  presentInstallReport({
    created: ["created.md"],
    updated: ["updated.md"],
    unchanged: ["unchanged.md"],
    preserved: ["AGENTS.md", "/home/test/.codex/prompts/abel-init.md", "profiles/session"],
    conflicts: ["AGENTS.md", "/home/test/.codex/prompts/abel-init.md"],
    removed: ["removed.md"],
    linked: ["/home/test/.claude/commands/abel-init.md"]
  }, output);

  assert.equal(
    messages[0],
    "安装摘要：新增 1，更新 1，未变 1，删除 1，链接 1，保留 3，冲突 2"
  );
  assert.equal(warnings.length, 1);
  assert.equal(messages[1], "已更新 1 个文件：\n- updated.md");
  assert.equal(messages[2], "已跳过 1 个未变化文件：\n- unchanged.md");
  assert.match(warnings[0], /检测到 2 个冲突/u);
  assert.match(warnings[0], /AGENTS\.md/u);
  assert.match(warnings[0], /\/home\/test\/\.codex\/prompts\/abel-init\.md/u);
  assert.match(warnings[0], /在原安装命令中加入 `--force`/u);
  assert.doesNotMatch(warnings[0], /abelworkflow install --force/u);
  assert.equal(
    messages[3],
    "另有 1 个非冲突路径已保留：\n- profiles/session"
  );

  const details = `${warnings[0]}\n${messages[3]}`;
  assert.equal(details.split("AGENTS.md").length - 1, 1);
  assert.equal(details.split("/home/test/.codex/prompts/abel-init.md").length - 1, 1);
  assert.equal(details.split("profiles/session").length - 1, 1);
});

test("every install report boundary rejects conflicts", () => {
  assert.doesNotThrow(() => assertNoInstallConflicts({ conflicts: [] }));
  assert.throws(
    () => assertNoInstallConflicts({ conflicts: ["skills/grok-search/SKILL.md"] }),
    /安装存在冲突/u
  );
});

async function writeFixtureFile(root, relativePath, content) {
  const target = join(root, relativePath);
  await mkdir(join(target, ".."), { recursive: true });
  await writeFile(target, content, "utf8");
}

test("explicit install exits 1 for reported conflicts and force-resolved install exits 0", async () => {
  const root = await mkdtemp(join(tmpdir(), "abelworkflow-cli-install-"));
  const homeDir = join(root, "home");
  const packageRoot = join(root, "source");
  const agentsDir = join(root, "deploy");
  const runtime = {
    homeDir,
    packageRoot,
    defaultAgentsDir: agentsDir,
    inputIsTTY: false,
    outputIsTTY: false,
    resolvePath: (value) => value
  };
  try {
    await writeFixtureFile(packageRoot, "package.json", `${JSON.stringify({ version: "1.0.0" })}\n`);
    await writeFixtureFile(packageRoot, "lib/templates/workflow/AGENTS.md", "managed agents\n");
    await writeFixtureFile(packageRoot, "lib/templates/workflow/commands/abel-init.md", "# init\n");
    await writeFixtureFile(packageRoot, "README.md", "# AbelWorkflow\n");
    await writeFixtureFile(agentsDir, "AGENTS.md", "user agents\n");

    assert.equal(await main(["install"], runtime), 1);
    assert.equal(await main(["install", "--force"], runtime), 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
