import * as p from "@clack/prompts";

const interactiveMenuDescriptors = [
  { value: "full-init", label: "完整初始化", hint: "同步 + 安装 + 配置", group: "main" },
  { value: "install", label: "仅同步工作流", group: "main" },
  { value: "grok-search", label: "配置 grok-search", hint: "技能", group: "skill" },
  { value: "context7", label: "配置 context7-auto-research", hint: "技能", group: "skill" },
  { value: "pi-cli", label: "配置/安装 Pi", hint: "CLI", group: "cli" },
  { value: "codex-cli", label: "配置/安装 Codex", hint: "CLI", group: "cli" },
  { value: "claude-cli", label: "配置/安装 Claude Code", hint: "CLI", group: "cli" },
  { value: "exit", label: "退出", group: "exit" }
];
const interactiveMenuDefaultValue = "full-init";
const cliToolLabels = {
  pi: "Pi",
  codex: "Codex",
  claude: "Claude Code"
};
class CancelledError extends Error {
  constructor(message = "用户取消") {
    super(message);
    this.name = "CancelledError";
  }
}

function buildCliToolMenuDescriptors(tool) {
  const label = cliToolLabels[tool];
  if (!label) throw new Error(`Unknown CLI tool: ${tool}`);
  return [
    { value: `${tool}-api`, label: `配置 ${label} API` },
    { value: `${tool}-install`, label: `安装/更新 ${label}` },
    ...(tool === "pi" ? [{ value: "pi-cadence", label: "安装/更新 cadence" }] : []),
    { value: "back", label: "返回上一级" }
  ];
}

function required(message = "此项不能为空") {
  return (value) => {
    if (value === undefined || value === null || (typeof value === "string" && value.trim() === "")) return message;
  };
}

function requiredUnlessExisting(existingValue, message = "此项不能为空") {
  const configured = typeof existingValue === "string" && existingValue.trim() !== "";
  return (value) => {
    const trimmed = typeof value === "string" ? value.trim() : value;
    if (trimmed === "-" || ((trimmed === undefined || trimmed === null || trimmed === "") && !configured)) {
      return message;
    }
  };
}

function resolvePasswordValue(userInput, existingValue) {
  if (typeof userInput === "string") {
    const trimmed = userInput.trim();
    if (trimmed === "") {
      if (typeof existingValue === "string" && existingValue.trim() === "") return undefined;
      return existingValue || undefined;
    }
    return trimmed === "-" ? undefined : trimmed;
  }
  if (typeof existingValue === "string" && existingValue.trim() === "") return undefined;
  return existingValue || undefined;
}

function passwordPromptOptions(message, existingValue, validate) {
  const configured = typeof existingValue === "string" && existingValue.trim() !== "";
  const hint = configured
    ? `（已配置，直接回车保留${validate ? "" : "；输入 - 清除"}）`
    : validate ? "" : "（输入 - 清除）";
  return {
    message: `${message}${hint}`,
    mask: "*",
    ...(validate ? { validate } : {})
  };
}

function assertNotCancelled(value) {
  if (p.isCancel(value)) throw new CancelledError();
}

async function passwordOrExisting({ message, existingValue, requiredMessage = "API Key 不能为空" }) {
  const input = await p.password(passwordPromptOptions(
    message,
    existingValue,
    requiredMessage ? requiredUnlessExisting(existingValue, requiredMessage) : undefined
  ));
  assertNotCancelled(input);
  return resolvePasswordValue(input, existingValue);
}

async function confirmOrCancel({ message, initialValue = false }) {
  const value = await p.confirm({ message, initialValue, active: "是", inactive: "否" });
  assertNotCancelled(value);
  return value;
}

async function selectOrCancel(options) {
  const value = await p.select(options);
  assertNotCancelled(value);
  return value;
}

export {
  assertNotCancelled,
  buildCliToolMenuDescriptors,
  CancelledError,
  confirmOrCancel,
  interactiveMenuDefaultValue,
  interactiveMenuDescriptors,
  passwordOrExisting,
  passwordPromptOptions,
  required,
  requiredUnlessExisting,
  resolvePasswordValue,
  selectOrCancel
};
