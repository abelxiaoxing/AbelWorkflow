import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const commandUrl = new URL("../lib/templates/workflow/commands/abel-implement.md", import.meta.url);

function readCommand() {
  return readFileSync(commandUrl, "utf8");
}

test("abel-implement validates OpenSpec readiness and task contracts", () => {
  const content = readCommand();

  assert.match(content, /^---\nname: abel-implement$/mu);
  assert.match(content, /do not invent.*decisions/isu);
  assert.match(content, /If any preflight item fails.*STOP/isu);
  assert.match(content, /openspec status --change <change-name> --json/u);
  assert.match(content, /openspec validate <change-name> --strict --type change/u);
  assert.match(content, /openspec instructions apply --change <change-name> --json/u);
  assert.match(content, /apply\.tracks/u);
  assert.match(content, /unified diff/u);
  assert.match(content, /Requirement.*Scenario.*Verification.*Task/su);
  assert.match(content, /verification type: property \| example \| E2E \| static/u);
});

test("abel-implement consumes design output as a trusted handoff", () => {
  const content = readCommand();

  assert.match(content, /trusted.*design.*handoff/isu);
  assert.doesNotMatch(content, /current conversation|require explicit user confirmation/iu);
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
  assert.match(content, /Final Review & Refactor/iu);
  assert.match(content, /affected-suite command/iu);
});

test("abel-implement records task completion and performs final verification", () => {
  const content = readCommand();

  assert.match(content, /After a task's TDD cycle completes.*checkbox/isu);
  assert.match(content, /target tests.*affected suites/isu);
  assert.match(content, /full-suite command/iu);
  assert.match(content, /Final Review & Refactor/iu);
  assert.match(content, /ready for user-authorized archive/iu);
});

test("abel-implement defines TDD orchestration and final review reporting", () => {
  const content = readCommand();

  assert.match(content, /subagents?/iu);
  assert.match(content, /Backend Review/iu);
  assert.match(content, /Frontend Review/iu);
  assert.match(content, /PROMPT:/u);
  assert.match(content, /TDD Output Format/iu);
  assert.match(content, /[┌┐└┘├┤│─]/u);
});
