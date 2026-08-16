import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const repoRoot = new URL("../", import.meta.url);

function read(path) {
  return readFileSync(new URL(path, repoRoot), "utf8");
}

test("abel-design is a gated, schema-driven design command", () => {
  const content = read("lib/templates/workflow/commands/abel-design.md");

  assert.match(content, /^---\nname: abel-design$/mu);
  assert.match(content, /argument-hint: \[requirement \| --change <change_name>\]/u);
  assert.match(content, /DESIGN MODE ONLY|NO IMPLEMENTATION/iu);
  assert.match(content, /assume or guess/iu);
  assert.match(content, /blocking decision.*user/isu);
  assert.match(content, /Gate A/iu);
  assert.match(content, /Gate B/iu);
  assert.match(content, /Decision Ledger/iu);
  assert.match(content, /PBT/iu);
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

test("abel-design defines durable gates and artifact controls", () => {
  const content = read("lib/templates/workflow/commands/abel-design.md");

  assert.match(content, /BLOCKING_DECISIONS/iu);
  assert.match(content, /subagents?/iu);
  assert.match(content, /Mandatory loop for EVERY/iu);
  assert.match(content, /Resume Rules/iu);
  assert.match(content, /Requirement.*Scenario.*Verification.*Task/su);
  assert.match(content, /apply\.tracks/u);
});

test("abel-design trusts prior design-stage gate completion when resuming", () => {
  const content = read("lib/templates/workflow/commands/abel-design.md");

  assert.match(content, /design-stage.*Gate.*trusted/isu);
  assert.doesNotMatch(content, /current conversation|re-confirm.*Gate approval/iu);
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
