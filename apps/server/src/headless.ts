/**
 * @file headless.ts
 * @author zhangbaohong
 * @date 2026-12-28
 * @description 无头运行时装配：CLI 与嵌入式调用共用（不起 HTTP 服务），返回数据库/CAS/插件宿主/注册表/工作流仓库/运行服务。
 * @see https://github.com/1241751430/AIVideo.git
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig, loadDotEnv } from "@aivideo/core";
import { PluginHost } from "@aivideo/plugin-host";
import { CasStore } from "./artifacts.js";
import { Db } from "./db.js";
import { NodeRegistry } from "./registry.js";
import { RunService, runWorkRoot } from "./runs.js";
import { syncPluginProviders } from "./plugin-providers.js";
import { WorkflowStore } from "./workflows.js";

export interface Runtime {
  cwd: string;
  db: Db;
  cas: CasStore;
  plugins: PluginHost;
  registry: NodeRegistry;
  workflows: WorkflowStore;
  runs: RunService;
  close(): Promise<void>;
}

/**
 * 功能：加载 data/secrets.env 到进程环境（与 server 同口径）。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
function loadSecrets(cwd: string): void {
  const path = join(cwd, "data", "secrets.env");
  if (!existsSync(path)) {
    return;
  }
  for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }
    const idx = trimmed.indexOf("=");
    if (idx <= 0) {
      continue;
    }
    const key = trimmed.slice(0, idx).trim();
    if (!(key in process.env)) {
      process.env[key] = trimmed.slice(idx + 1).trim().replace(/^(["'])(.*)\1$/, "$2");
    }
  }
}

/**
 * 功能：创建完整运行时（按需建 data 目录）；不启动 HTTP 服务。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
export async function createRuntime(cwd: string = process.cwd()): Promise<Runtime> {
  loadSecrets(cwd);
  loadDotEnv(cwd);
  void loadConfig(cwd);
  const dataDir = join(cwd, "data");
  const db = new Db(join(dataDir, "db.sqlite"));
  const cas = new CasStore(join(dataDir, "cas"), db);
  const disabledRow = db.get<{ value: string }>("SELECT value FROM settings WHERE key = 'disabledPlugins'");
  let disabled: string[] = [];
  if (disabledRow?.value) {
    try {
      disabled = JSON.parse(disabledRow.value) as string[];
    } catch {
      disabled = [];
    }
  }
  const plugins = new PluginHost({ cwd, disabled });
  // 插件声明的 Provider：加载后同步进 @aivideo/providers 注册表；安装/卸载/启停/重载都会经 onChange 重新同步。
  const registeredProviders = new Map<string, { capability: "text" | "image" | "video" | "speech" | "music" | "vision"; type: string; pluginId: string }>();
  const workflows = new WorkflowStore(db, cwd);
  plugins.onChange = async () => {
    await syncPluginProviders(plugins, registeredProviders);
    // 插件自带的工作流模板随插件启停一起同步（卸载/禁用后模板随之消失）。
    workflows.syncPluginWorkflows(plugins.list());
  };
  await plugins.loadAll();
  workflows.syncPluginWorkflows(plugins.list());
  const registry = new NodeRegistry(plugins);
  const runs = new RunService({ cwd, db, cas, registry, workRoot: runWorkRoot(cwd) });
  return {
    cwd,
    db,
    cas,
    plugins,
    registry,
    workflows,
    runs,
    async close() {
      await runs.shutdown(5000);
      await plugins.close();
      db.close();
    }
  };
}
