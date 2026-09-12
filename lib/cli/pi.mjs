import * as p from "@clack/prompts";
import * as promptApi from "./prompts.mjs";
import { promptPiConfiguration, persistPiConfiguration } from "../providers/pi.mjs";
import { installCadence, installCliTool } from "../tools/cli-installer.mjs";

function createPiActions(paths, withExtensionsPresent, runtime = {}) {
  const operations = {
    withExtensionsPresent,
    installCli: () => installCliTool("pi", promptApi),
    installCadence,
    warn: (message) => p.log.warn(message),
    success: (message) => p.log.success(message),
    promptConfiguration: () => promptPiConfiguration(paths, promptApi),
    persistConfiguration: (intent) => persistPiConfiguration(paths, intent),
    ...runtime
  };
  async function cadence() {
    await operations.installCadence();
    operations.success("cadence 安装/更新完成");
  }

  return {
    async install() {
      if (!await operations.installCli()) return { cadenceFailed: false };
      try {
        await cadence();
        return { cadenceFailed: false };
      } catch (error) {
        operations.warn(`Pi CLI 已安装，cadence 安装失败：${error.message || String(error)}。可在 Pi 菜单选择“安装/更新 cadence”重试；API 配置仍可继续。`);
        return { cadenceFailed: true };
      }
    },
    cadence,
    configure: () => operations.withExtensionsPresent(paths, async (guard) => {
      await guard();
      const intent = await operations.promptConfiguration();
      await guard();
      await operations.persistConfiguration(intent);
    })
  };
}

export { createPiActions };
