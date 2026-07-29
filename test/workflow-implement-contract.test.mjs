import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const commandUrl = new URL("../lib/templates/workflow/commands/abel-implement.md", import.meta.url);

function readCommand() {
  return readFileSync(commandUrl, "utf8");
}

test("abel-implement is concise and validates OpenSpec readiness", () => {
  const content = readCommand();
  const nonblankLines = content.split("\n").filter((line) => line.trim()).length;

  assert.match(content, /^---\nname: abel-implement$/mu);
  assert.match(content, /assumptions.*unknowns/iu);
  assert.match(content, /critical unknown.*stop.*ask/isu);
  assert.match(content, /openspec status --change <change-name> --json/u);
  assert.match(content, /openspec validate <change-name> --strict --type change/u);
  assert.match(content, /openspec instructions apply --change <change-name> --json/u);
  assert.match(content, /apply\.tracks/u);
  assert.match(content, /unified diff/u);
  assert.ok(nonblankLines < 100, `${nonblankLines} nonblank lines`);
});

test("abel-implement preserves test-first Red Green Refactor semantics", () => {
  const content = readCommand();
  const red = content.indexOf("Red");
  const green = content.indexOf("Green", red);
  const refactor = content.indexOf("Refactor", green);

  assert.ok(red >= 0 && red < green && green < refactor);
  assert.match(content, /Red.*fail.*target|fail.*expected reason/isu);
  assert.match(content, /Green.*minimal/isu);
  assert.match(content, /Refactor.*tests.*green/isu);
  assert.match(content, /baseline/iu);
  assert.match(content, /final verification|affected.*full.*suite/isu);
  assert.match(content, /rg.*rg --files.*git grep.*direct file reads/isu);
});

test("abel-implement records completion only after final verification", () => {
  const content = readCommand();
  const normalized = content.toLowerCase();
  const affected = content.indexOf("affected verification");
  const fullSuite = content.indexOf("full-suite baseline command", affected);
  const finalOpenSpec = content.indexOf("openspec validate <change-name> --strict --type change", fullSuite);
  const markComplete = normalized.indexOf("mark each implemented task complete", finalOpenSpec);

  assert.ok(affected >= 0, "affected verification");
  assert.ok(affected < fullSuite, "full suite must follow affected verification");
  assert.ok(fullSuite < finalOpenSpec, "OpenSpec verification must follow the full suite");
  assert.ok(finalOpenSpec < markComplete, "completion must follow final verification");
  assert.match(content, /verification fails.*remain incomplete/isu);
  assert.match(content, /resumed run.*selects them again/isu);
});

test("abel-implement avoids fixed orchestration and rigid reports", () => {
  const content = readCommand();

  assert.doesNotMatch(content, /Gate A|Gate B/u);
  assert.doesNotMatch(content, /subagents?|backend|frontend/iu);
  assert.doesNotMatch(content, /PROMPT:|TDD Output Format/u);
  assert.doesNotMatch(content, /[┌┐└┘├┤│─]/u);
});
