/**
 * @file index.ts
 * @author zhangbaohong
 * @date 2026-12-28
 * @description 插件宿主：发现并加载 TS / Python 插件，汇总节点定义与执行器；支持安装（npm 包 / 本地目录）、启用/禁用、卸载。
 * @see https://github.com/1241751430/AIVideo.git
 */
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { NodeDefinition, NodeExecutor } from "@aivideo/graph";
import type { NodeModule, PluginExport, ProviderSpec } from "@aivideo/node-sdk";
import { discoverPlugins, readPluginManifest, satisfiesEngine, type DiscoveredPlugin, type PluginManifest } from "./manifest.js";
import { PythonBridge } from "./python-bridge.js";

const execFileAsync = promisify(execFile);

export * from "./manifest.js";
export * from "./python-bridge.js";

/** 宿主中一个已加载插件的运行时视图。 */
export interface LoadedPlugin {
  manifest: PluginManifest;
  dir: string;
  kind: "local" | "npm";
  enabled: boolean;
  status: "loaded" | "incompatible" | "error";
  error?: string;
  nodes: NodeDefinition[];
  /** 插件声明的模型 Provider（清单 providers + register(api).registerProvider 的并集）。 */
  providers: ProviderSpec[];
}

export interface PluginHostOptions {
  cwd: string;
  /** 插件目录根（默认 <cwd>/data/plugins）。 */
  pluginsRoot?: string;
  /** Python SDK 根（默认 <cwd>/sdk/python）。 */
  pythonSdkRoot?: string;
  /** 禁用集合（插件 id 列表），由服务端/设置持久化后注入。 */
  disabled?: string[];
}

/**
 * 功能：插件宿主：扫描插件目录、加载 TS 节点（进程内 import）与 Python 节点（子进程桥），提供统一节点定义与执行器查询。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
export class PluginHost {
  private readonly plugins: LoadedPlugin[] = [];
  private readonly executors = new Map<string, NodeExecutor>();
  private readonly bridges = new Map<string, PythonBridge>();
  private readonly pluginsRoot: string;
  private readonly pythonSdkRoot: string;
  private readonly venvsRoot: string;
  private readonly disabled: Set<string>;
  /** 每次加载/安装/卸载/重载后触发的回调（服务端据此同步插件声明的 Provider）。 */
  onChange?: () => void | Promise<void>;

  /**
   * 功能：构造宿主并记录目录约定。
   * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
   */
  constructor(private readonly options: PluginHostOptions) {
    this.pluginsRoot = options.pluginsRoot ?? resolve(options.cwd, "data", "plugins");
    this.pythonSdkRoot = options.pythonSdkRoot ?? resolve(options.cwd, "sdk", "python");
    this.venvsRoot = join(this.pluginsRoot, ".venvs");
    this.disabled = new Set(options.disabled ?? []);
  }

  /**
   * 功能：扫描并加载全部插件；单个插件失败只标记自身 error，不影响其他插件。
   * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
   */
  async loadAll(): Promise<LoadedPlugin[]> {
    const discovered = discoverPlugins(this.pluginsRoot);
    for (const item of discovered) {
      await this.loadOne(item);
    }
    await this.notifyChange();
    return this.plugins;
  }

  /**
   * 功能：通知宿主外部监听者（如服务端同步插件的 Provider 注册），并吞掉回调异常以免影响插件操作本身。
   * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
   */
  private async notifyChange(): Promise<void> {
    if (!this.onChange) {
      return;
    }
    try {
      await this.onChange();
    } catch (error) {
      console.warn(`[plugin-host] onChange 回调失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * 功能：加载单个插件：先校验引擎范围，再按清单加载 TS 节点与 Python 节点。
   * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
   */
  private async loadOne(item: DiscoveredPlugin): Promise<void> {
    const enabled = !this.disabled.has(item.manifest.id);
    const entry: LoadedPlugin = {
      manifest: item.manifest,
      dir: item.dir,
      kind: item.kind,
      enabled,
      status: "loaded",
      nodes: [],
      providers: [...(item.manifest.providers ?? [])]
    };
    if (!enabled) {
      this.plugins.push(entry);
      return;
    }
    if (!satisfiesEngine(item.manifest.engines?.aivideo)) {
      entry.status = "incompatible";
      entry.error = `需要 aivideo ${item.manifest.engines?.aivideo}，当前宿主版本不满足`;
      this.plugins.push(entry);
      return;
    }
    try {
      // 内联在清单里的节点定义（无执行器的纯声明——用于占位/文档）。
      const declared = item.manifest.nodes ?? [];
      entry.nodes.push(...declared);
      if (item.manifest.ts) {
        const entryPath = resolve(item.dir, item.manifest.ts);
        const mod = (await import(pathToFileURL(entryPath).href)) as Partial<PluginExport> & { default?: PluginExport };
        const exported = mod.default ?? mod;
        const modules = (exported.nodes ?? []) as NodeModule[];
        if (exported.register) {
          const api = {
            version: item.manifest.version,
            registerNode: (nodeModule: NodeModule) => {
              modules.push(nodeModule);
            },
            registerProvider: (spec: ProviderSpec) => {
              entry.providers.push(spec);
            }
          };
          await exported.register(api);
        }
        for (const nodeModule of modules) {
          entry.nodes.push(nodeModule.definition);
          this.executors.set(nodeModule.definition.type, nodeModule.execute);
        }
      }
      if (item.manifest.python?.module) {
        const bridge = new PythonBridge(item.manifest.id, item.dir, item.manifest, this.venvsRoot, this.pythonSdkRoot);
        const defs = await bridge.start();
        this.bridges.set(item.manifest.id, bridge);
        for (const def of defs) {
          entry.nodes.push(def);
          this.executors.set(def.type, bridge.executorFor(def.type));
        }
      }
    } catch (error) {
      entry.status = "error";
      entry.error = error instanceof Error ? error.message : String(error);
    }
    this.plugins.push(entry);
  }

  /**
   * 功能：全部已加载插件的节点定义映射（含内置节点由调用方追加）。
   * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
   */
  nodeDefinitions(): NodeDefinition[] {
    return this.plugins.flatMap((plugin) => plugin.nodes);
  }

  /**
   * 功能：取某节点类型的插件执行器。
   * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
   */
  executorFor(nodeType: string): NodeExecutor | undefined {
    return this.executors.get(nodeType);
  }

  /**
   * 功能：已加载插件列表（供 API 展示）。
   * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
   */
  list(): LoadedPlugin[] {
    return this.plugins;
  }

  /**
   * 功能：安装插件：本地路径直接拷贝进 pluginsRoot；npm 包名用 npm --ignore-scripts --prefix 安装后再发现。
   * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
   */
  async install(source: string): Promise<{ ok: true; pluginId?: string } | { ok: false; error: string }> {
    mkdirSync(this.pluginsRoot, { recursive: true });
    const isPath = source.startsWith("/") || source.startsWith("./") || source.startsWith("../") || existsSync(resolve(optionsCwd(this.options), source));
    try {
      if (isPath) {
        const src = resolve(optionsCwd(this.options), source);
        const manifest = readPluginManifest(src);
        if (!manifest) {
          return { ok: false, error: `目录里没有 ${"aivideo.plugin.json"}：${src}` };
        }
        const target = join(this.pluginsRoot, manifest.id.replace(/[^A-Za-z0-9._-]/g, "_"));
        rmSync(target, { recursive: true, force: true });
        cpSync(src, target, { recursive: true });
        if (manifest.python?.module && manifest.python.requirements && existsSync(join(target, manifest.python.requirements))) {
          await ensureVenv(target, join(this.venvsRoot, manifest.id), manifest.id);
        }
        await this.reload(manifest.id);
        await this.notifyChange();
        return { ok: true, pluginId: manifest.id };
      }
      // npm 包：安装到 pluginsRoot 下的 node_modules（ignore-scripts 防安装期执行代码）。
      writeFileSync(join(this.pluginsRoot, "package.json"), JSON.stringify({ name: "aivideo-plugins", private: true }, null, 2));
      await execFileAsync("npm", ["install", "--ignore-scripts", "--no-audit", "--no-fund", "--prefix", this.pluginsRoot, source], { timeout: 180_000 });
      await this.loadAll();
      await this.notifyChange();
      const found = this.plugins.find((plugin) => plugin.dir.includes("node_modules") && plugin.status === "loaded");
      return { ok: true, pluginId: found?.manifest.id };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  /**
   * 功能：卸载插件：删除其目录（npm 包场景从 node_modules 移除），并停止其 Python 桥。
   * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
   */
  async remove(pluginId: string): Promise<boolean> {
    const found = this.plugins.find((plugin) => plugin.manifest.id === pluginId);
    if (!found) {
      return false;
    }
    const bridge = this.bridges.get(pluginId);
    if (bridge) {
      await bridge.stop();
      this.bridges.delete(pluginId);
    }
    rmSync(found.dir, { recursive: true, force: true });
    const index = this.plugins.indexOf(found);
    if (index >= 0) {
      this.plugins.splice(index, 1);
    }
    for (const node of found.nodes) {
      this.executors.delete(node.type);
    }
    this.disabled.delete(pluginId);
    await this.notifyChange();
    return true;
  }

  /**
   * 功能：更新某插件的启用/禁用标记（toggle 后立即生效，reload 时据此决定是否加载）。
   * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
   */
  setDisabled(pluginId: string, disabled: boolean): void {
    if (disabled) {
      this.disabled.add(pluginId);
    } else {
      this.disabled.delete(pluginId);
    }
  }

  /**
   * 功能：热重载指定插件（先卸载旧的内存记录与桥，再重新加载）。
   * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
   */
  async reload(pluginId: string): Promise<void> {
    const index = this.plugins.findIndex((plugin) => plugin.manifest.id === pluginId);
    if (index >= 0) {
      const old = this.plugins[index]!;
      for (const node of old.nodes) {
        this.executors.delete(node.type);
      }
      const bridge = this.bridges.get(pluginId);
      if (bridge) {
        await bridge.stop();
        this.bridges.delete(pluginId);
      }
      this.plugins.splice(index, 1);
    }
    const discovered = discoverPlugins(this.pluginsRoot).find((item) => item.manifest.id === pluginId);
    if (discovered) {
      await this.loadOne(discovered);
    }
    await this.notifyChange();
  }

  /**
   * 功能：停止所有 Python 桥（服务优雅关闭时调用）。
   * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
   */
  async close(): Promise<void> {
    for (const bridge of this.bridges.values()) {
      await bridge.stop();
    }
    this.bridges.clear();
  }
}

/**
 * 功能：取宿主 cwd 选项（用于解析相对本地路径）。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
function optionsCwd(options: PluginHostOptions): string {
  return options.cwd;
}

/**
 * 功能：为带 requirements.txt 的 Python 插件创建独立 venv 并安装依赖（无 venv 可用时直接返回）。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
async function ensureVenv(pluginDir: string, venvDir: string, pluginId: string): Promise<void> {
  try {
    if (!existsSync(join(venvDir, "bin", "python"))) {
      mkdirSync(venvDir, { recursive: true });
      await execFileAsync("python3", ["-m", "venv", venvDir], { timeout: 120_000 });
    }
    const pip = join(venvDir, "bin", "pip");
    if (existsSync(pip)) {
      await execFileAsync(pip, ["install", "-r", join(pluginDir, "requirements.txt")], { timeout: 600_000 });
    }
    void pluginId;
  } catch (error) {
    console.warn(`[plugin:${pluginId}] venv 依赖安装失败：${error instanceof Error ? error.message : String(error)}`);
  }
}

/** 供 CLI/测试使用：列出 node_modules 里的插件包名。 */
export function listPluginPackages(pluginsRoot: string): string[] {
  const nodeModules = join(pluginsRoot, "node_modules");
  if (!existsSync(nodeModules)) {
    return [];
  }
  return readdirSync(nodeModules).filter((name) => !name.startsWith("."));
}
