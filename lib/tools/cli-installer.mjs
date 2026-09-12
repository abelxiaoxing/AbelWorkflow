import { spawn, spawnSync } from "node:child_process";
import * as p from "@clack/prompts";
import c from "picocolors";
import { getPlatform, isWindows } from "../paths.mjs";

function getRunCommandSpawnOptions(platform = getPlatform()) {
  return { stdio: "inherit", shell: platform === "win32" };
}

function commandExists(command) {
  const checker = isWindows() ? "where" : "which";
  return spawnSync(checker, [command], { stdio: "ignore" }).status === 0;
}

async function runCommand(command, args) {
  await new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(command, args, getRunCommandSpawnOptions());
    child.on("error", rejectPromise);
    child.on("close", (code) => {
      if (code === 0) {
        resolvePromise();
        return;
      }
      rejectPromise(new Error(`${command} ${args.join(" ")} exited with code ${code}`));
    });
  });
}

async function installCadence(run = runCommand) {
  await run("pi", ["install", "npm:@abelxiaoxing/cadence"]);
}

function detectPackageManager(exists = commandExists) {
  if (exists("bun")) return "bun";
  if (exists("npm")) return "npm";
  return null;
}

function buildCliToolInstallCommand({ packageManager = "npm", packageName, skipScripts = false }) {
  if (packageManager === "bun") {
    return {
      command: "bun",
      args: [
        "add",
        "-g",
        ...(skipScripts ? ["--ignore-scripts"] : []),
        packageName
      ]
    };
  }
  return {
    command: "npm",
    args: [
      "install",
      "-g",
      ...(skipScripts ? ["--ignore-scripts"] : []),
      packageName,
      "--force"
    ]
  };
}

function getNpmInstallHelp(platform = getPlatform()) {
  const platformLabel = {
    darwin: "macOS",
    win32: "Windows",
    linux: "Linux"
  }[platform] || platform;
  return {
    platformLabel,
    mainlandUrl: "https://npmmirror.com/mirrors/node/",
    officialUrl: "https://nodejs.org/en/download/"
  };
}

async function installCliTool(tool, { confirmOrCancel }, runtime = {}) {
  const exists = runtime.commandExists ?? commandExists;
  const run = runtime.runCommand ?? runCommand;
  const toolConfig = {
    claude: {
      label: "Claude Code",
      command: "claude",
      packageName: "@anthropic-ai/claude-code"
    },
    codex: {
      label: "Codex",
      command: "codex",
      packageName: "@openai/codex"
    },
    pi: {
      label: "Pi",
      command: "pi",
      packageName: "@earendil-works/pi-coding-agent",
      skipScripts: true
    }
  }[tool];

  if (!toolConfig) throw new Error(`Unsupported tool: ${tool}`);

  const packageManager = detectPackageManager(exists);
  if (!packageManager) {
    const help = getNpmInstallHelp();
    p.log.warn(`未检测到 bun 或 npm，无法安装 ${toolConfig.label}。`);
    p.log.message(`推荐先安装 Bun: https://bun.sh/install`);
    p.log.message(`${help.platformLabel} 也可先安装 Node.js/npm，再重新运行安装。`);
    p.log.message(`中国大陆镜像: ${help.mainlandUrl}`);
    p.log.message(`官方下载页: ${help.officialUrl}`);
    return false;
  }

  const installed = exists(toolConfig.command);
  if (installed) {
    const shouldUpdate = await confirmOrCancel({
      message: `${toolConfig.label} 已检测到，是否继续安装/更新？`,
      initialValue: false
    });
    if (!shouldUpdate) {
      p.log.message(`跳过 ${toolConfig.label} 安装。`);
      return false;
    }
  }

  const installCommand = buildCliToolInstallCommand({ ...toolConfig, packageManager });
  const spinner = (runtime.spinner ?? p.spinner)();
  spinner.start(`正在使用 ${packageManager} 安装 ${toolConfig.label}...`);
  try {
    await run(installCommand.command, installCommand.args);
    spinner.stop(`${toolConfig.label} 安装完成`);
    return true;
  } catch (error) {
    spinner.cancel(c.red(`${toolConfig.label} 安装失败: ${error.message}`));
    throw error;
  }
}

export {
  buildCliToolInstallCommand,
  detectPackageManager,
  getNpmInstallHelp,
  getRunCommandSpawnOptions,
  installCliTool,
  installCadence,
  commandExists
};
