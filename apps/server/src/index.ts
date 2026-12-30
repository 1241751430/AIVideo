/**
 * @file index.ts
 * @author zhangbaohong
 * @date 2026-12-28
 * @description 服务端主入口：加载配置与密钥、初始化 SQLite/CAS/插件宿主/节点注册表/运行服务，挂载 API 与前端静态资源并监听端口，支持优雅关闭。
 * @see https://github.com/1241751430/AIVideo.git
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { loadConfig, loadDotEnv } from "@aivideo/core";
import { PluginHost } from "@aivideo/plugin-host";
import { CasStore } from "./artifacts.js";
import { ChatService } from "./chat.js";
import { Db } from "./db.js";
import { NodeRegistry } from "./registry.js";
import { apiRoutes } from "./routes.js";
import { RunService, runWorkRoot } from "./runs.js";
import { syncPluginProviders } from "./plugin-providers.js";
import { WorkflowStore } from "./workflows.js";

const STATIC_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".png": "image/png",
  ".json": "application/json",
  ".woff2": "font/woff2"
};

/**
 * 功能：主引导：装配依赖、恢复未完成 run、托管前端构建产物（apps/web/dist）并启动 HTTP 服务。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
async function bootstrap(): Promise<void> {
  const cwd = process.cwd();
  loadSecrets(cwd);
  loadDotEnv(cwd);
  const config = loadConfig(cwd);

  const dataDir = join(cwd, "data");
  const db = new Db(join(dataDir, "db.sqlite"));
  const cas = new CasStore(join(dataDir, "cas"), db);

  // 插件禁用集合来自 settings（用户切换持久化），在宿主加载前注入。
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
  const chat = new ChatService({ db, workflows, runs, registry });

  const app = new Hono();
  app.route("/api", apiRoutes({ cwd, db, cas, registry, runs, workflows, plugins, chat }));

  // 前端：优先 apps/web/dist（Vite 构建产物）；未构建时回退到最小占位页。
  const here = dirname(fileURLToPath(import.meta.url));
  const webDist = resolve(cwd, "apps", "web", "dist");
  const hasWeb = existsSync(join(webDist, "index.html"));
  app.get("*", (c) => {
    if (!hasWeb) {
      return c.html(
        `<!doctype html><meta charset="utf-8"><title>AIVideo</title><body style="font-family:system-ui;padding:40px"><h1>AIVideo 平台服务已启动</h1><p>API 可用；前端尚未构建，请运行 <code>pnpm --filter @aivideo/web build</code> 后刷新。</p></body>`
      );
    }
    const pathname = decodeURIComponent(new URL(c.req.url).pathname);
    const candidate = resolve(webDist, pathname === "/" ? "index.html" : pathname.replace(/^\/+/, ""));
    const target = candidate.startsWith(webDist) && existsSync(candidate) && statSync(candidate).isFile() ? candidate : join(webDist, "index.html");
    const type = STATIC_TYPES[extname(target).toLowerCase()] ?? "application/octet-stream";
    const cache = /\/assets\/[A-Za-z0-9._-]+$/.test(pathname) ? "public, max-age=31536000, immutable" : "no-cache";
    return new Response(readFileSync(target), { headers: { "Content-Type": type, "Cache-Control": cache } });
  });

  const host = process.env.AIVIDEO_SERVER_HOST ?? "127.0.0.1";
  const port = Number(process.env.AIVIDEO_SERVER_PORT ?? 8787);
  const server = serve({ fetch: app.fetch, hostname: host, port }, () => {
    console.log(`[aivideo] 平台服务已启动：http://${host === "0.0.0.0" ? "127.0.0.1" : host}:${port}`);
    console.log(`[aivideo] 节点 ${registry.definitions().length} 个，插件 ${plugins.list().length} 个，工作流 ${workflows.list().length} 个`);
    if (config.profiles[config.defaults.profile]) {
      console.log(`[aivideo] 默认 profile：${config.defaults.profile}`);
    }
  });
  runs.recover();
  installShutdown(server, runs, plugins, db);
}

/**
 * 功能：加载 data/secrets.env（设置页写入的密钥）到进程环境（仅当变量未设置时）。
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
    const value = trimmed.slice(idx + 1).trim().replace(/^(["'])(.*)\1$/, "$2");
    if (!(key in process.env)) {
      process.env[key] = value;
    }
  }
}

/**
 * 功能：注册 SIGINT/SIGTERM 优雅关闭：中止运行中 run、停止 Python 插件桥、关闭数据库连接。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
function installShutdown(
  server: ReturnType<typeof serve>,
  runs: RunService,
  plugins: PluginHost,
  db: Db
): void {
  let closing = false;
  const shutdown = (signal: NodeJS.Signals): void => {
    if (closing) {
      process.exit(1);
    }
    closing = true;
    console.log(`\n[aivideo] 收到 ${signal}，正在安全退出…`);
    const timer = setTimeout(() => process.exit(1), 15_000);
    timer.unref();
    void runs
      .shutdown(10_000)
      .then(() => plugins.close())
      .then(() => {
        db.close();
        if ("closeAllConnections" in server && typeof server.closeAllConnections === "function") {
          server.closeAllConnections();
        }
        server.close(() => process.exit(0));
      })
      .catch(() => process.exit(1));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

void bootstrap().catch((error: Error) => {
  console.error(`[aivideo] 启动失败：${error.message}`);
  process.exit(1);
});
