import { resolve } from "node:path";
import { stdin as input, stdout as output } from "node:process";
import * as p from "@clack/prompts";
import c from "picocolors";
import { assertInteractiveMenuSupported, parseArgs } from "./args.mjs";
import * as promptApi from "./prompts.mjs";
import { createPiActions } from "./pi.mjs";
import {
  ensurePiExtensionsPresent,
  ensureSkillPresent,
  installWorkflow,
  packageVersionFor
} from "../installer/install.mjs";
import { withDeploymentLock } from "../installer/lock.mjs";
import {
  finalizeProviderInstallMetadata,
  getPreviousManagedCodexAgentFiles,
  readInstallMetadata,
  writeInstallMetadata
} from "../installer/state.mjs";
import { configureClaudeApi } from "../providers/claude.mjs";
import { configureCodexApi } from "../providers/codex.mjs";
import {
  configureContext7Env,
  configureGrokSearchEnv
} from "../providers/skills.mjs";
import { installCliTool } from "../tools/cli-installer.mjs";
import { createPaths, defaultPaths, pathToLabel } from "../paths.mjs";

const {
  buildCliToolMenuDescriptors,
  CancelledError,
  interactiveMenuDefaultValue,
  interactiveMenuDescriptors
} = promptApi;

const installReportSummaryFields = [
  ["新增", "created"],
  ["更新", "updated"],
  ["未变", "unchanged"],
  ["删除", "removed"],
  ["链接", "linked"],
  ["保留", "preserved"],
  ["冲突", "conflicts"]
];

function uniqueReportPaths(paths = []) {
  return [...new Set(paths)];
}

function presentInstallReport(report, reportOutput) {
  const pathsByField = Object.fromEntries(installReportSummaryFields.map(([, field]) => [
    field,
    uniqueReportPaths(report[field])
  ]));
  reportOutput.message(`安装摘要：${installReportSummaryFields
    .map(([label, field]) => `${label} ${pathsByField[field].length}`)
    .join("，")}`);

  for (const [message, field] of [
    ["已更新", "updated"],
    ["已跳过", "unchanged"]
  ]) {
    const paths = pathsByField[field];
    if (paths.length > 0) {
      reportOutput.message([
        `${message} ${paths.length} 个${field === "unchanged" ? "未变化" : ""}文件：`,
        ...paths.map((path) => `- ${path}`)
      ].join("\n"));
    }
  }

  const conflictPaths = pathsByField.conflicts;
  const conflictSet = new Set(conflictPaths);
  const preservedPaths = pathsByField.preserved.filter((path) => !conflictSet.has(path));
  if (conflictPaths.length > 0) {
    reportOutput.warn([
      `检测到 ${conflictPaths.length} 个冲突，相关路径已保留：`,
      ...conflictPaths.map((path) => `- ${path}`),
      "确认可覆盖后，请在原安装命令中加入 `--force` 后重试。"
    ].join("\n"));
  }
  if (preservedPaths.length > 0) {
    reportOutput.message([
      `另有 ${preservedPaths.length} 个非冲突路径已保留：`,
      ...preservedPaths.map((path) => `- ${path}`)
    ].join("\n"));
  }
}

function assertNoInstallConflicts(report) {
  if (uniqueReportPaths(report.conflicts).length > 0) {
    throw new Error("托管资源安装存在冲突");
  }
}

async function runManagedInstall(options) {
  const report = await installWorkflow(options);
  presentInstallReport(report, p.log);
  assertNoInstallConflicts(report);
  return report;
}

async function ensureSkillPresentWithReport(paths, skillName, continuation) {
  return ensureSkillPresent(paths, skillName, async (report, guard) => {
    presentInstallReport(report, p.log);
    assertNoInstallConflicts(report);
    return continuation ? continuation(guard) : report;
  });
}

async function ensurePiExtensionsPresentWithReport(paths, continuation) {
  return ensurePiExtensionsPresent(paths, async (report, guard) => {
    presentInstallReport(report, p.log);
    assertNoInstallConflicts(report);
    return continuation ? continuation(guard) : report;
  });
}

function printHelp() {
  console.log(`${c.bold("AbelWorkflow")} ${c.cyan("installer")}

${c.bold("Usage:")}
  ${c.cyan("npx abelworkflow")}
  ${c.cyan("npx abelworkflow init")}
  ${c.cyan("npx abelworkflow install")}
  ${c.cyan("npx abelworkflow install --force")}
  ${c.cyan("npx abelworkflow install --agents-dir /custom/path")}

${c.bold("Default behavior:")}
  - npx abelworkflow: open the interactive setup menu.
  - npx abelworkflow install: sync already selected skills, extensions, and Pi links.
`);
}

async function configureProviderWithMetadata(paths, configure) {
  return withDeploymentLock(paths, async (guard) => {
    await guard();
    const metadata = await readInstallMetadata(paths);
    const packageVersion = await packageVersionFor(paths, metadata);
    const overrides = await configure(metadata, guard);
    await writeInstallMetadata(paths, finalizeProviderInstallMetadata({
      previousMetadata: metadata,
      packageVersion,
      overrides
    }), { guard });
  });
}

async function configureCodexForPaths(paths) {
  await configureProviderWithMetadata(paths, async (metadata, guard) => {
    const result = await configureCodexApi(paths, promptApi, {
      guard,
      managedCodexAgentFiles: getPreviousManagedCodexAgentFiles(metadata)
    });
    return {
      managedCodexAgentFiles: result.managedCodexAgentFiles
    };
  });
}

async function configureClaudeForPaths(paths) {
  await configureClaudeApi(paths, promptApi);
}

async function runInteractiveMenu(options) {
  p.intro(c.bold(c.bgCyan(c.black(" AbelWorkflow Setup "))));
  p.log.message(`托管目录: ${c.cyan(pathToLabel(options.agentsDir))}`);

  const buildOption = (d) => {
    const opt = { value: d.value, label: d.label };
    if (d.hint) {
      opt.hint = d.hint;
    }
    return opt;
  };
  const pi = createPiActions(options.paths, ensurePiExtensionsPresentWithReport);
  const cliToolMenus = {
    pi: {
      title: "Pi",
      install: pi.install,
      configure: pi.configure,
      cadence: pi.cadence
    },
    codex: {
      title: "Codex",
      install: () => installCliTool("codex", promptApi),
      configure: () => configureCodexForPaths(options.paths)
    },
    claude: {
      title: "Claude Code",
      install: () => installCliTool("claude", promptApi),
      configure: () => configureClaudeForPaths(options.paths)
    }
  };
  const runCliToolMenu = async (tool) => {
    const menu = cliToolMenus[tool];
    const actions = {
      [`${tool}-api`]: menu.configure,
      [`${tool}-install`]: menu.install,
      ...(tool === "pi" ? { "pi-cadence": menu.cadence } : {})
    };
    while (true) {
      const choice = await p.select({
        message: `请选择 ${menu.title} 操作`,
        options: buildCliToolMenuDescriptors(tool).map(buildOption),
        initialValue: `${tool}-api`
      });

      if (p.isCancel(choice) || choice === "back") {
        return;
      }

      const action = actions[choice];
      if (!action) {
        p.log.warn(`未知 CLI 工具菜单选项: ${choice}`);
        continue;
      }
      try {
        await action();
      } catch (error) {
        if (choice !== "pi-cadence") throw error;
        p.log.warn(`cadence 安装失败：${error.message || String(error)}。可再次选择此项重试。`);
      }
    }
  };
  const menuActions = {
    "grok-search": async () => configureGrokSearchEnv(options.paths, (paths, continuation) => ensureSkillPresentWithReport(paths, "grok-search", continuation), promptApi),
    context7: async () => configureContext7Env(options.paths, (paths, continuation) => ensureSkillPresentWithReport(paths, "context7-auto-research", continuation), promptApi),
    "pi-cli": async () => runCliToolMenu("pi"),
    "codex-cli": async () => runCliToolMenu("codex"),
    "claude-cli": async () => runCliToolMenu("claude")
  };

  while (true) {
    const selectOptions = [
      { value: "__sep_skills__", label: "─── 技能配置 ───", disabled: true },
      ...interactiveMenuDescriptors
        .filter((d) => d.group === "skill")
        .map(buildOption),
      { value: "__sep_cli__", label: "─── CLI 工具 ───", disabled: true },
      ...interactiveMenuDescriptors
        .filter((d) => d.group === "cli")
        .map(buildOption),
      { value: "__sep_exit__", label: "────────────────", disabled: true },
      ...interactiveMenuDescriptors
        .filter((d) => d.group === "exit")
        .map(buildOption)
    ];

    const choice = await p.select({
      message: "请选择操作",
      options: selectOptions,
      initialValue: interactiveMenuDefaultValue
    });

    if (p.isCancel(choice)) {
      p.outro(c.gray("已退出"));
      return;
    }
    if (choice === "exit") {
      p.outro(c.gray("已退出"));
      return;
    }

    const action = menuActions[choice];
    if (!action) {
      p.log.warn(`未知菜单选项: ${choice}`);
      continue;
    }

    try {
      await action();
    } catch (error) {
      if (error instanceof CancelledError) {
        p.log.warn("操作已取消，返回菜单");
        continue;
      }
      throw error;
    }
  }
}

async function main(argv, runtime = {}) {
  const options = parseArgs(argv, {
    defaultAgentsDir: runtime.defaultAgentsDir || defaultPaths.agentsDir,
    resolvePath: runtime.resolvePath || resolve
  });

  if (options.command === "help") {
    printHelp();
    return 0;
  }

  if (options.command === "install") {
    try {
      await runManagedInstall({
        ...options,
        paths: createPaths({
          homeDir: runtime.homeDir ?? defaultPaths.homeDir,
          packageRoot: runtime.packageRoot ?? defaultPaths.packageRoot,
          agentsDir: options.agentsDir
        })
      });
    } catch (error) {
      const message = `操作失败: ${error.message || String(error)}`;
      p.outro(c.red(message));
      return 1;
    }
    return 0;
  }

  assertInteractiveMenuSupported({
    command: options.command,
    inputIsTTY: runtime.inputIsTTY ?? input.isTTY,
    outputIsTTY: runtime.outputIsTTY ?? output.isTTY
  });

  try {
    await runInteractiveMenu({
      ...options,
      paths: createPaths({
        homeDir: runtime.homeDir ?? defaultPaths.homeDir,
        packageRoot: runtime.packageRoot ?? defaultPaths.packageRoot,
        agentsDir: options.agentsDir
      })
    });
    return 0;
  } catch (error) {
    const message = `操作失败: ${error.message || String(error)}`;
    p.outro(c.red(message));
    return 1;
  }
}

export {
  assertNoInstallConflicts,
  configureProviderWithMetadata,
  main,
  presentInstallReport
};
