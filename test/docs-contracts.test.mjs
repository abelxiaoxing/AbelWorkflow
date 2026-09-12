import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const repoRoot = new URL("../", import.meta.url);
const developmentContext = `Development context: work is currently in the development phase, and this is a development repository.
Do not retain runtime user state in the repository or shipped artifacts, and do not preserve compatibility layers for unreleased behavior.
Prefer deleting obsolete code paths; keep code and prompts concise and avoid over-engineering.
This context does not by itself authorize destructive changes to user files or credentials outside the repository.`;

function read(path) {
  return readFileSync(new URL(path, repoRoot), "utf8");
}

test("README documents cadence ownership and automatic installation", () => {
  const readme = read("README.md");
  assert.match(readme, /pi install npm:@abelxiaoxing\/cadence/u);
  assert.match(readme, /不再安装这些命令或 skills/u);
  assert.match(readme, /Claude\/Codex.*继续保留/u);
});

test("README documents current source and deployment safety contracts", () => {
  const readme = read("README.md");

  assert.match(readme, /Node\.js\s*22|Node\.js.*>=?\s*22/iu);
  assert.match(readme, /~\/src\/AbelWorkflow/u);
  assert.match(readme, /npm ci --prefix skills\/dev-browser/u);
  assert.match(readme, /npm run build --prefix skills\/dev-browser/u);
  assert.match(readme, /pip install -r skills\/grok-search\/requirements\.txt/u);
  assert.match(readme, /install --agents-dir ~\/\.agents/u);
  assert.match(readme, /Claude API.*默认模板.*保留已有权限数组/su);
  assert.match(readme, /其他 Provider.*保留|保留其他 Provider/su);
  assert.doesNotMatch(readme, /用户 token.*保持不变/su);
  assert.match(readme, /运行时.*只读|只读.*运行时/su);
  assert.match(readme, /显式.*配置.*\.env|\.env.*显式.*配置/su);
  assert.doesNotMatch(readme, /源码安装会在同步前构建/u);
  assert.match(readme, /冲突.*失败/su);
  const browserInstall = readme.indexOf("npm ci --prefix skills/dev-browser");
  const browserBuild = readme.indexOf("npm run build --prefix skills/dev-browser");
  const workflowInstall = readme.indexOf("node bin/abelworkflow.mjs install --agents-dir ~/.agents");
  assert.ok(browserInstall >= 0 && browserInstall < browserBuild);
  assert.ok(browserBuild < workflowInstall);
  assert.match(readme, /npm ci --omit=dev --prefix ~\/\.agents\/skills\/dev-browser/u);
});

test("README states precise Provider ownership and optional Time runtime requirements", () => {
  const readme = read("README.md");

  assert.match(readme, /Python\s*3\.9\+.*Time|Time.*Python\s*3\.9\+/su);
  assert.match(readme, /Windows.*tzdata|tzdata.*Windows/su);
  assert.match(readme, /Claude.*`ANTHROPIC_MODEL`/su);
  assert.match(readme, /Claude.*`CLAUDE_CODE_SUBAGENT_MODEL`/su);
  assert.match(readme, /Claude.*`attribution`.*`includeCoAuthoredBy`.*(?:删除|清理|弃用)/su);
  assert.match(readme, /Claude.*`TaskCreate`.*`TaskGet`.*`TaskUpdate`.*`TaskList`/su);
  assert.match(readme, /Claude.*`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`.*`API_TIMEOUT_MS`/su);
  assert.match(readme, /Claude.*`ANTHROPIC_AUTH_TOKEN`.*(?:删除|清理)/su);
  assert.match(readme, /Codex.*`approval_policy = "never"`.*`sandbox_mode = "danger-full-access"`.*完全权限/su);
  assert.match(readme, /Codex.*`OPENAI_API_KEY`/su);
  assert.match(readme, /Codex.*`auth_mode`.*`preferred_auth_method`.*`temp_env_key`.*API Key.*`auth\.json`.*旧登录认证/su);
  assert.match(readme, /Codex.*最新稳定版.*`responses_websockets`.*`responses_websockets_v2`/su);
  assert.match(readme, /`wire_api = "responses"`.*`supports_websockets = true`.*优先.*WebSocket/su);
  assert.match(readme, /`https:\/\/relay\.example\/v1`.*`wss:\/\/relay\.example\/v1\/responses`/su);
  assert.match(readme, /WebSocket Upgrade.*Responses API WebSocket.*HTTP\/SSE/su);
  assert.match(readme, /能力声明.*(?:不会|不做).*探测/su);
  assert.match(readme, /Pi.*`defaultProvider`.*`defaultModel`/su);
  assert.doesNotMatch(readme, /不注入全局权限或模型默认值/u);
});

test("dev-browser docs keep temporary artifacts outside the installed skill", () => {
  const skill = read("skills/dev-browser/SKILL.md");

  assert.doesNotMatch(skill, /`tmp\//u);
  assert.doesNotMatch(skill, /node tmp\//u);
  assert.match(skill, /installed `dev-browser` skill directory as read-only/u);
  assert.match(skill, /OS temporary directory or task workspace/u);
  assert.match(skill, /delete files you created when the task ends/u);
  assert.match(skill, /import \{ tmpdir \} from "node:os";/u);
  assert.match(skill, /import \{ join \} from "node:path";/u);
  assert.match(skill, /pathToFileURL/u);
  assert.match(skill, /process\.argv\[2\]/u);
  assert.match(skill, /join\(tmpdir\(\), "dev-browser-screenshot\.png"\)/u);
});

test("repository instructions carry the development context", () => {
  assert.ok(read("AGENTS.md").includes(developmentContext));
});
