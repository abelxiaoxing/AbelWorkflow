import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const repoRoot = new URL("../", import.meta.url);
const repoRootPath = fileURLToPath(repoRoot);
const forbiddenPatterns = [
  new RegExp(["RUNTIME_", "CONTRACT\\.md"].join(""), "u"),
  new RegExp(["\\bAsk", "UserQuestions\\b"].join(""), "u")
];

test("document contract enumerates repository-owned files without recursive workspace reads", () => {
  const source = readFileSync(fileURLToPath(import.meta.url), "utf8");

  assert.match(source, /spawnSync\("git", \["ls-files"/u);
  assert.doesNotMatch(source, new RegExp(["readdir", "Sync"].join(""), "u"));
});

function getDocumentFiles() {
  const result = spawnSync("git", ["ls-files", "--cached", "-z", "--", "*.md", "*.toml"], {
    cwd: repoRootPath,
    encoding: "utf8"
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.split("\0").filter((path) => path && existsSync(join(repoRootPath, path)));
}

test("document files do not reference removed runtime-contract placeholders", () => {
  const offenders = [];

  for (const relativePath of getDocumentFiles()) {
    const content = readFileSync(join(repoRootPath, relativePath), "utf8");
    const matches = forbiddenPatterns
      .filter((pattern) => pattern.test(content))
      .map((pattern) => pattern.source);

    if (matches.length > 0) {
      offenders.push(`${relativePath}: ${matches.join(", ")}`);
    }
  }

  assert.deepEqual(offenders, []);
});

test("skill runtime sources never install dependencies implicitly", () => {
  const runtimeSources = [
    "skills/grok-search/scripts/groksearch_cli.py",
    "skills/dev-browser/scripts/start.ts",
    "skills/dev-browser/src/startup.ts",
    "skills/dev-browser/src/runtime.ts"
  ];

  for (const relativePath of runtimeSources) {
    const content = readFileSync(join(repoRootPath, relativePath), "utf8");
    assert.doesNotMatch(
      content,
      /node:child_process|\bsubprocess\b|Bun\.spawn|\bexeca\b|\b(?:spawn|execFile|execSync)\s*\(/u,
      relativePath
    );
  }
});

function runContext7Help(scriptPath) {
  return spawnSync(process.execPath, [scriptPath, "--help"], {
    encoding: "utf8"
  });
}

function runContext7Mock(scenario) {
  const directory = mkdtempSync(join(tmpdir(), "abelworkflow-context7-response-"));
  const scriptPath = join(directory, "context7-api.cjs");
  const preloadPath = join(directory, "https-preload.cjs");

  try {
    cpSync(join(repoRootPath, "skills", "context7-auto-research", "context7-api.cjs"), scriptPath);
    writeFileSync(preloadPath, [
      "const https = require('https');",
      "const { EventEmitter } = require('events');",
      "https.get = (_url, _options, callback) => {",
      "  const request = new EventEmitter();",
      "  request.setTimeout = () => {};",
      "  request.destroy = (error) => error && process.nextTick(() => request.emit('error', error));",
      "  const response = new EventEmitter();",
      "  const scenario = process.env.CONTEXT7_TEST_SCENARIO;",
      "  response.statusCode = scenario === 'large-http-error' ? 500 : 200;",
      "  response.destroy = () => {};",
      "  process.nextTick(() => {",
      "    callback(response);",
      "    if (scenario === 'invalid-json') response.emit('data', '{');",
      "    if (scenario === 'invalid-null') response.emit('data', 'null');",
      "    if (scenario === 'invalid-scalar') response.emit('data', '\"ok\"');",
      "    if (scenario === 'large-http-error') response.emit('data', Buffer.alloc(8 * 1024 * 1024, 97));",
      "    if (scenario === 'oversized') response.emit('data', Buffer.alloc(10 * 1024 * 1024 + 1, 97));",
      "    if (scenario === 'response-error') response.emit('error', new Error('response socket failed'));",
      "    else if (scenario === 'aborted') {",
      "      response.emit('aborted');",
      "      response.emit('error', new Error('aborted socket cleanup'));",
      "    }",
      "    else response.emit('end');",
      "  });",
      "  return request;",
      "};",
      ""
    ].join("\n"));

    return spawnSync(
      process.execPath,
      ["--require", preloadPath, scriptPath, "search", "react", "query"],
      {
        encoding: "utf8",
        env: { ...process.env, CONTEXT7_TEST_SCENARIO: scenario },
        maxBuffer: 12 * 1024 * 1024
      }
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function assertContext7StructuredFailure(result, messagePattern) {
  assert.notEqual(result.status, 0, result.stderr || result.stdout);
  assert.equal(result.stderr, "");
  const output = JSON.parse(result.stdout);
  assert.equal(output.ok, false);
  assert.equal(output.error.command, "search");
  assert.match(output.error.message, messagePattern);
}

test("Context7 uses an explicit CommonJS runtime under the root module scope", () => {
  const skillDirectory = join(repoRootPath, "skills", "context7-auto-research");
  const cjsPath = join(skillDirectory, "context7-api.cjs");
  const skill = readFileSync(join(skillDirectory, "SKILL.md"), "utf8");

  assert.equal(existsSync(join(skillDirectory, "context7-api.js")), false);
  assert.equal(existsSync(cjsPath), true);
  assert.doesNotMatch(skill, /context7-api\.js/u);
  assert.match(skill, /context7-api\.cjs/u);

  const result = runContext7Help(cjsPath);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(`${result.stdout}${result.stderr}`, /context7-api\.cjs/u);
});

test("Context7 CommonJS runtime works from an isolated type-module copy", () => {
  const directory = mkdtempSync(join(tmpdir(), "abelworkflow-context7-"));
  const skillDirectory = join(directory, "context7-auto-research");
  try {
    writeFileSync(join(directory, "package.json"), "{\"type\":\"module\"}\n");
    cpSync(join(repoRootPath, "skills", "context7-auto-research"), skillDirectory, { recursive: true });

    const result = runContext7Help(join(skillDirectory, "context7-api.cjs"));
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.match(`${result.stdout}${result.stderr}`, /context7-api\.cjs/u);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("Context7 rejects malformed JSON and invalid response shapes", () => {
  assertContext7StructuredFailure(runContext7Mock("invalid-json"), /invalid JSON/iu);
  assertContext7StructuredFailure(runContext7Mock("invalid-null"), /invalid response shape/iu);
  assertContext7StructuredFailure(runContext7Mock("invalid-scalar"), /invalid response shape/iu);
});

test("Context7 rejects responses above its explicit byte limit", () => {
  assertContext7StructuredFailure(runContext7Mock("oversized"), /exceeded .* bytes/iu);
});

test("Context7 reports response stream errors and aborts as structured failures", () => {
  assertContext7StructuredFailure(runContext7Mock("response-error"), /response socket failed/iu);
  assertContext7StructuredFailure(runContext7Mock("aborted"), /response aborted/iu);
});

test("Context7 flushes large structured failures before exiting", () => {
  assertContext7StructuredFailure(runContext7Mock("large-http-error"), /API Error 500/iu);
});

test("Context7 stops an open stdin stream after its read timeout", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "abelworkflow-context7-stdin-"));
  const scriptPath = join(directory, "context7-api.cjs");
  const preloadPath = join(directory, "timeout-preload.cjs");
  t.after(() => rmSync(directory, { recursive: true, force: true }));

  cpSync(join(repoRootPath, "skills", "context7-auto-research", "context7-api.cjs"), scriptPath);
  writeFileSync(preloadPath, [
    "const originalSetTimeout = global.setTimeout;",
    "global.setTimeout = (callback, delay, ...args) => originalSetTimeout(callback, Math.min(delay, 25), ...args);",
    ""
  ].join("\n"));

  const child = spawn(
    process.execPath,
    ["--require", preloadPath, scriptPath, "search", "react", "-"],
    { stdio: ["pipe", "pipe", "pipe"] }
  );
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });

  const result = await new Promise((resolve, reject) => {
    let forced = false;
    const timer = setTimeout(() => {
      forced = true;
      child.kill("SIGKILL");
    }, 1000);
    child.once("error", reject);
    child.once("close", (status, signal) => {
      clearTimeout(timer);
      resolve({ forced, signal, status });
    });
  });

  assert.equal(result.forced, false, "Context7 remained alive after reporting the stdin timeout");
  assert.equal(result.signal, null);
  assert.equal(result.status, 1);
  assert.equal(stderr, "");
  assert.match(JSON.parse(stdout).error.message, /Timed out waiting for stdin/iu);
});

test("Context7 keeps the first empty dotenv assignment", () => {
  const directory = mkdtempSync(join(tmpdir(), "abelworkflow-context7-env-"));
  const scriptPath = join(directory, "context7-api.cjs");
  const preloadPath = join(directory, "https-preload.cjs");
  try {
    cpSync(join(repoRootPath, "skills", "context7-auto-research", "context7-api.cjs"), scriptPath);
    writeFileSync(join(directory, ".env"), "CONTEXT7_API_KEY=\nCONTEXT7_API_KEY=stale\n");
    writeFileSync(preloadPath, [
      "const https = require('https');",
      "const { EventEmitter } = require('events');",
      "https.get = (_url, options, callback) => {",
      "  process.stdout.write(`authorization=${options.headers.Authorization ?? ''}\\n`);",
      "  const response = new EventEmitter();",
      "  response.statusCode = 200;",
      "  process.nextTick(() => {",
      "    callback(response);",
      "    response.emit('data', '{}');",
      "    response.emit('end');",
      "  });",
      "  return { setTimeout() {}, on() {}, destroy() {} };",
      "};",
      ""
    ].join("\n"));

    const result = spawnSync(
      process.execPath,
      ["--require", preloadPath, scriptPath, "search", "react", "query"],
      {
        encoding: "utf8",
        env: { ...process.env, CONTEXT7_API_KEY: "" }
      }
    );

    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.match(result.stdout, /^authorization=$/mu);
    assert.doesNotMatch(result.stdout, /Bearer stale/u);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("Context7 explicit empty environment key disables a stale dotenv key", () => {
  const directory = mkdtempSync(join(tmpdir(), "abelworkflow-context7-env-"));
  const scriptPath = join(directory, "context7-api.cjs");
  const preloadPath = join(directory, "https-preload.cjs");
  try {
    cpSync(join(repoRootPath, "skills", "context7-auto-research", "context7-api.cjs"), scriptPath);
    writeFileSync(join(directory, ".env"), "CONTEXT7_API_KEY=stale-secret\n");
    writeFileSync(preloadPath, [
      "const https = require('https');",
      "const { EventEmitter } = require('events');",
      "https.get = (_url, options, callback) => {",
      "  process.stdout.write(`authorization=${options.headers.Authorization ?? ''}\\n`);",
      "  const response = new EventEmitter();",
      "  response.statusCode = 200;",
      "  process.nextTick(() => {",
      "    callback(response);",
      "    response.emit('data', '{}');",
      "    response.emit('end');",
      "  });",
      "  return { setTimeout() {}, on() {}, destroy() {} };",
      "};",
      ""
    ].join("\n"));

    const result = spawnSync(
      process.execPath,
      ["--require", preloadPath, scriptPath, "search", "react", "query"],
      {
        encoding: "utf8",
        env: { ...process.env, CONTEXT7_API_KEY: "" }
      }
    );

    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.match(result.stdout, /^authorization=$/mu);
    assert.doesNotMatch(result.stdout, /Bearer stale-secret/u);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
