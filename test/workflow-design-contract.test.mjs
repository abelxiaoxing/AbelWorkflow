import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const repoRoot = new URL("../", import.meta.url);

function read(path) {
  return readFileSync(new URL(path, repoRoot), "utf8");
}

test("abel-design is a concise, schema-driven design command", () => {
  const content = read("lib/templates/workflow/commands/abel-design.md");
  const nonblankLines = content.split("\n").filter((line) => line.trim()).length;

  assert.match(content, /^---\nname: abel-design$/mu);
  assert.match(content, /argument-hint: \[requirement \| --change <change_name>\]/u);
  assert.match(content, /design only|do not implement/iu);
  assert.match(content, /assumptions.*unknowns/iu);
  assert.match(content, /critical unknown.*stop.*ask/isu);
  assert.ok(nonblankLines < 100, `${nonblankLines} nonblank lines`);
});

test("abel-design keeps durable retrieval and OpenSpec contracts", () => {
  const content = read("lib/templates/workflow/commands/abel-design.md");

  assert.match(content, /rg.*rg --files.*git grep.*direct file reads/isu);
  assert.match(content, /openspec status --change <change-name> --json/u);
  assert.match(content, /openspec instructions <artifact-id> --change <change-name> --json/u);
  assert.match(content, /openspec new change <change-name>/u);
  assert.match(content, /openspec validate <change-name> --strict --type change/u);
  assert.match(content, /schemaName|schema/u);
  assert.match(content, /apply\.tracks/u);
  assert.match(content, /Requirement.*Scenario.*Verification.*Task/su);
  assert.match(content, /unified diff/u);
});

test("abel-design avoids rigid orchestration policy", () => {
  const content = read("lib/templates/workflow/commands/abel-design.md");

  assert.doesNotMatch(content, /Gate A|Gate B|BLOCKING_DECISIONS/u);
  assert.doesNotMatch(content, /subagents?|backend|frontend/iu);
  assert.doesNotMatch(content, /PBT|property \| example \| E2E \| static/u);
  assert.doesNotMatch(content, /Mandatory loop for EVERY|Resume Rules|Output Format/iu);
  assert.doesNotMatch(content, /[┌┐└┘├┤│─]/u);
});

test("workflow documentation exposes design and the complete core command profile", () => {
  const documents = [
    read("README.md"),
    read("AGENTS.md"),
    read("lib/templates/workflow/AGENTS.md")
  ];
  const coreCommands = ["propose", "explore", "apply", "update", "sync", "archive"];

  for (const document of documents) {
    assert.match(document, /\/abel-design\b/u);
    for (const command of coreCommands) assert.ok(document.includes(`/opsx:${command}`), command);
    for (const command of ["openspec view", "openspec status"]) assert.ok(document.includes(command), command);
  }
});
