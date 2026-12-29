/**
 * @file plugin-providers.ts
 * @author zhangbaohong
 * @date 2026-12-28
 * @description 插件 Provider 同步：把插件清单 / register(api) 声明的 providers 工厂登记进 @aivideo/providers 注册表，卸载/禁用时回收。
 * @see https://github.com/1241751430/AIVideo.git
 */
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { ProviderConfig } from "@aivideo/core";
import { registerProviderFactory, unregisterProviderFactory } from "@aivideo/providers";
import type { PluginHost } from "@aivideo/plugin-host";
import type { ProviderSpec } from "@aivideo/node-sdk";

/** 由插件登记的 Provider 记录：用于下一次同步时先回收再重新登记。 */
interface RegisteredProvider {
  capability: ProviderSpec["capability"];
  type: string;
  pluginId: string;
}

/**
 * 功能：工厂模块的导出形状：默认导出工厂函数，或具名导出 createProvider。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
type ProviderFactoryFn = (id: string, config: ProviderConfig) => unknown;

/**
 * 功能：同步全部插件声明的 Provider：先回收上一次插件登记的、再按当前已启用插件重新登记。
 * 单个 Provider 解析失败只告警，不影响其他插件与其他能力。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
export async function syncPluginProviders(plugins: PluginHost, registered: Map<string, RegisteredProvider>): Promise<void> {
  // 1) 回收上一轮所有插件登记（保留内置 type；这里只存在插件登记过的记录）。
  for (const [key, item] of registered) {
    unregisterProviderFactory(item.capability, item.type);
    registered.delete(key);
  }
  // 2) 按当前插件列表重新登记。
  for (const plugin of plugins.list()) {
    if (!plugin.enabled || plugin.status !== "loaded") {
      continue;
    }
    for (const spec of plugin.providers) {
      if (!spec || typeof spec.type !== "string" || !spec.type) {
        continue;
      }
      try {
        const factory = await resolveFactory(plugin.dir, spec);
        registerProviderFactory(spec.capability, spec.type, factory);
        registered.set(`${spec.capability}:${spec.type}`, {
          capability: spec.capability,
          type: spec.type,
          pluginId: plugin.dir
        });
      } catch (error) {
        console.warn(
          `[plugin-providers] 插件 ${plugin.manifest.id} 的 Provider ${spec.type} 注册失败：${error instanceof Error ? error.message : String(error)}`
        );
      }
    }
  }
}

/**
 * 功能：加载插件的 Provider 工厂模块并取出工厂函数；entry 缺省时尝试从插件 TS 入口的导出里找。
 * 支持的写法：`export default (id, config) => provider` 或 `export function createProvider(id, config)`。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
async function resolveFactory(pluginDir: string, spec: ProviderSpec): Promise<ProviderFactoryFn> {
  if (!spec.entry) {
    throw new Error("缺少 entry（Provider 工厂所在模块的相对路径）");
  }
  const entryPath = resolve(pluginDir, spec.entry);
  if (!existsSync(entryPath)) {
    throw new Error(`入口不存在：${entryPath}`);
  }
  const mod = (await import(pathToFileURL(entryPath).href)) as {
    default?: unknown;
    createProvider?: unknown;
  };
  const candidate = typeof mod.default === "function" ? mod.default : mod.createProvider;
  if (typeof candidate !== "function") {
    throw new Error(`入口未导出工厂函数（default 或 createProvider）：${entryPath}`);
  }
  return candidate as ProviderFactoryFn;
}
