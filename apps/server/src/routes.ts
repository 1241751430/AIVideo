/**
 * @file routes.ts
 * @author zhangbaohong
 * @date 2026-12-28
 * @description 服务端 API 路由：节点/工作流/运行（含 SSE）/产物/上传/插件/提供者/设置/成本。无鉴权（本地优先）。
 * @see https://github.com/1241751430/AIVideo.git
 */
import { createReadStream, existsSync, statSync } from "node:fs";
import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { validateWorkflow, type Workflow } from "@aivideo/graph";
import { appConfig, invalidateConfigCache, profileEnvironment, providersFor } from "@aivideo/plugins-core";
import { loadDotEnv } from "@aivideo/core";
import { testProviders } from "@aivideo/providers";
import { guessMime } from "./artifacts.js";
import type { ChatService } from "./chat.js";
import type { Db } from "./db.js";
import type { CasStore } from "./artifacts.js";
import type { NodeRegistry } from "./registry.js";
import type { RunService } from "./runs.js";
import type { PluginHost } from "@aivideo/plugin-host";
import type { WorkflowStore } from "./workflows.js";

export interface ApiDeps {
  cwd: string;
  db: Db;
  cas: CasStore;
  registry: NodeRegistry;
  runs: RunService;
  workflows: WorkflowStore;
  plugins: PluginHost;
  chat: ChatService;
}

/**
 * 功能：组装全部 /api 路由；路由只做参数解析与转发，业务在 RunService / WorkflowStore / PluginHost 里。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
export function apiRoutes(deps: ApiDeps): Hono {
  const api = new Hono();
  const { db, cas, registry, runs, workflows, plugins, chat } = deps;

  // ---------- 对话编排 ----------
  api.get("/chat/sessions", (c) => c.json({ sessions: chat.listSessions() }));
  api.post("/chat/sessions", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { workflowId?: string } | null;
    try {
      return c.json({ session: chat.createSession(body?.workflowId) }, 201);
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });
  api.get("/chat/sessions/:id", (c) => {
    const detail = chat.getSession(c.req.param("id"));
    return detail ? c.json(detail) : c.json({ error: "session not found" }, 404);
  });
  api.post("/chat/sessions/:id/messages", async (c) => {
    const body = (await c.req.json().catch(() => null)) as { text?: string } | null;
    if (!body?.text) {
      return c.json({ error: "missing text" }, 400);
    }
    try {
      return c.json(await chat.sendMessage(c.req.param("id"), body.text));
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });
  api.post("/chat/sessions/:id/accept", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { run?: boolean } | null;
    try {
      return c.json(chat.accept(c.req.param("id"), { run: body?.run === true }));
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 409);
    }
  });
  api.delete("/chat/sessions/:id", (c) => {
    const ok = chat.deleteSession(c.req.param("id"));
    return ok ? c.json({ ok: true }) : c.json({ error: "session not found" }, 404);
  });

  // ---------- 健康 ----------
  api.get("/healthz", (c) =>
    c.json({
      ok: true,
      version: "0.2.0",
      nodes: registry.definitions().length,
      plugins: plugins.list().length,
      activeRuns: runs.activeRunIds().length,
      queuedRuns: runs.listRuns(200).filter((item) => item.status === "queued").length
    })
  );

  // ---------- 节点 ----------
  api.get("/nodes", (c) => {
    const q = (c.req.query("q") ?? "").trim().toLowerCase();
    const all = registry.definitions();
    const filtered = q
      ? all.filter((def) =>
          [def.type, def.title, def.category, def.description ?? ""].some((field) => field.toLowerCase().includes(q))
        )
      : all;
    return c.json({ nodes: filtered, categories: [...new Set(all.map((def) => def.category))] });
  });
  api.get("/nodes/:type", (c) => {
    const def = registry.get(c.req.param("type"));
    return def ? c.json(def) : c.json({ error: "node type not found" }, 404);
  });

  // ---------- 工作流 ----------
  api.get("/workflows", (c) => c.json({ workflows: workflows.list() }));
  api.post("/workflows/validate", async (c) => {
    const body = (await c.req.json().catch(() => null)) as Workflow | null;
    if (!body) {
      return c.json({ error: "invalid workflow body" }, 400);
    }
    const diagnostics = validateWorkflow(body, registry.definitionMap());
    return c.json({ ok: !diagnostics.some((d) => d.severity === "error"), diagnostics });
  });
  api.post("/workflows/import", async (c) => {
    const body = (await c.req.json().catch(() => null)) as (Workflow & { id?: string }) | null;
    if (!body || !Array.isArray(body.nodes)) {
      return c.json({ error: "invalid workflow json" }, 400);
    }
    // 导入时换新 id，避免覆盖已有同名工作流
    const created = workflows.save({ ...body, id: `user.${Date.now().toString(36)}` });
    return c.json({ workflow: created, workflows: workflows.list() });
  });
  api.get("/workflows/:id", (c) => {
    const workflow = workflows.get(c.req.param("id"));
    return workflow ? c.json(workflow) : c.json({ error: "workflow not found" }, 404);
  });
  api.get("/workflows/:id/export", (c) => {
    const text = workflows.export(c.req.param("id"));
    if (!text) {
      return c.json({ error: "workflow not found" }, 404);
    }
    return new Response(text, { headers: { "Content-Type": "application/json", "Content-Disposition": `attachment; filename="${c.req.param("id")}.json"` } });
  });
  api.post("/workflows", async (c) => {
    const body = (await c.req.json().catch(() => null)) as (Partial<Workflow> & { id?: string }) | null;
    if (!body) {
      return c.json({ error: "invalid body" }, 400);
    }
    const saved = workflows.save(body);
    if (!saved) {
      return c.json({ error: "内置工作流不可覆盖；请另存为新工作流" }, 409);
    }
    return c.json({ workflow: saved, workflows: workflows.list() });
  });
  api.put("/workflows/:id", async (c) => {
    const id = c.req.param("id");
    const existing = workflows.get(id);
    if (!existing) {
      return c.json({ error: "workflow not found" }, 404);
    }
    if (existing.builtin) {
      return c.json({ error: "内置工作流不可修改；请保存为新工作流" }, 409);
    }
    const body = (await c.req.json().catch(() => null)) as Partial<Workflow> | null;
    if (!body) {
      return c.json({ error: "invalid body" }, 400);
    }
    const saved = workflows.save({ ...body, id });
    return c.json({ workflow: saved });
  });
  api.delete("/workflows/:id", (c) => {
    const removed = workflows.remove(c.req.param("id"));
    return removed ? c.json({ ok: true }) : c.json({ error: "not found or builtin" }, 404);
  });

  // ---------- 运行 ----------
  api.get("/runs", (c) => c.json({ runs: runs.listRuns(Number(c.req.query("limit")) || 100) }));
  api.post("/runs", async (c) => {
    const body = (await c.req.json().catch(() => null)) as {
      workflow?: Workflow;
      workflowId?: string;
      inputs?: Record<string, Record<string, unknown>>;
      profile?: string;
      targetNodeIds?: string[];
      guided?: boolean;
    } | null;
    if (!body) {
      return c.json({ error: "invalid body" }, 400);
    }
    try {
      const row = runs.createRun(body);
      return c.json({ run: { id: row.id, status: row.status } });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });
  api.get("/runs/:id", (c) => {
    const detail = runs.getRunDetail(c.req.param("id"));
    return detail ? c.json(detail) : c.json({ error: "run not found" }, 404);
  });
  api.post("/runs/:id/cancel", (c) => {
    const ok = runs.cancelRun(c.req.param("id"));
    return ok ? c.json({ ok: true }) : c.json({ error: "run not running or not queued" }, 409);
  });
  api.post("/runs/:id/confirm", async (c) => {
    const body = (await c.req.json().catch(() => null)) as { approved?: boolean } | null;
    const ok = runs.confirmRun(c.req.param("id"), body?.approved !== false);
    return ok ? c.json({ ok: true }) : c.json({ error: "no pending review" }, 409);
  });
  api.post("/runs/:id/retry", (c) => {
    const ok = runs.retryRun(c.req.param("id"));
    return ok ? c.json({ ok: true }) : c.json({ error: "run not found or already running" }, 409);
  });
  api.delete("/runs/:id", (c) => {
    const ok = runs.deleteRun(c.req.param("id"));
    return ok ? c.json({ ok: true }) : c.json({ error: "run not found or still running" }, 409);
  });
  api.get("/runs/:id/events", (c) => {
    const runId = c.req.param("id");
    if (!runs.getRunRow(runId)) {
      return c.json({ error: "run not found" }, 404);
    }
    const lastEventId = Number(c.req.header("Last-Event-ID") ?? c.req.query("lastEventId") ?? 0) || 0;
    return streamSSE(c, async (stream) => {
      let closed = false;
      let resolveDone: (() => void) | null = null;
      const done = new Promise<void>((resolvePromise) => {
        resolveDone = resolvePromise;
      });
      const unsubscribe = runs.subscribe(runId, lastEventId, (event, seq, at) => {
        if (closed) {
          return;
        }
        void stream.writeSSE({ id: String(seq), event: event.type, data: JSON.stringify({ seq, at, ...event }) });
        if (event.type === "run.finished" || event.type === "run.failed" || event.type === "run.cancelled") {
          // 终态事件送达后结束流（延迟一点让客户端收到）
          setTimeout(() => resolveDone?.(), 50);
        }
      });
      // 若订阅时 run 已终态且没有新事件，直接结束
      const row = runs.getRunRow(runId);
      if (row && ["done", "failed", "cancelled"].includes(row.status)) {
        setTimeout(() => resolveDone?.(), 150);
      }
      stream.onAbort(() => {
        closed = true;
        unsubscribe();
        resolveDone?.();
      });
      await done;
      closed = true;
      unsubscribe();
    });
  });

  // ---------- 产物 ----------
  api.get("/artifacts/:id", (c) => {
    const record = cas.getRecord(c.req.param("id"));
    return record ? c.json(record) : c.json({ error: "artifact not found" }, 404);
  });
  api.get("/artifacts/:id/content", (c) => {
    const record = cas.getRecord(c.req.param("id"));
    if (!record) {
      return c.json({ error: "artifact not found" }, 404);
    }
    const path = cas.blobPath(record.id);
    if (!existsSync(path)) {
      return c.json({ error: "artifact blob missing" }, 404);
    }
    const total = statSync(path).size;
    const range = c.req.header("Range");
    const baseHeaders: Record<string, string> = {
      "Content-Type": record.mime,
      "Accept-Ranges": "bytes",
      "Cache-Control": "public, max-age=31536000, immutable",
      "Content-Disposition": `inline; filename="${encodeURIComponent(record.name ?? record.id.slice(0, 12))}"`
    };
    if (range) {
      const match = range.match(/bytes=(\d*)-(\d*)/);
      if (match) {
        const start = match[1] ? Number(match[1]) : 0;
        const end = match[2] ? Math.min(Number(match[2]), total - 1) : total - 1;
        if (start <= end && start < total) {
          const stream = createReadStream(path, { start, end });
          return new Response(stream as unknown as ReadableStream, {
            status: 206,
            headers: {
              ...baseHeaders,
              "Content-Range": `bytes ${start}-${end}/${total}`,
              "Content-Length": String(end - start + 1)
            }
          });
        }
      }
    }
    const stream = createReadStream(path);
    return new Response(stream as unknown as ReadableStream, {
      headers: { ...baseHeaders, "Content-Length": String(total) }
    });
  });

  // ---------- 上传（原始二进制 → CAS） ----------
  api.post("/uploads", async (c) => {
    const filename = c.req.header("x-filename") ?? `upload-${Date.now()}`;
    const buffer = Buffer.from(await c.req.arrayBuffer());
    if (buffer.length === 0) {
      return c.json({ error: "empty body" }, 400);
    }
    const ref = await cas.putBuffer(buffer, {
      name: filename,
      mime: c.req.header("content-type") ?? guessMime(filename),
      provenance: { kind: "user_uploaded", license: "user-provided", retrievedAt: new Date().toISOString() }
    });
    return c.json({ artifact: ref });
  });

  // ---------- 插件 ----------
  api.get("/plugins", (c) => c.json({ plugins: plugins.list() }));
  api.post("/plugins/install", async (c) => {
    const body = (await c.req.json().catch(() => null)) as { source?: string } | null;
    if (!body?.source) {
      return c.json({ error: "missing source" }, 400);
    }
    const result = await plugins.install(body.source);
    if (!result.ok) {
      return c.json({ error: result.error }, 400);
    }
    persistPlugins(db, plugins);
    return c.json({ ok: true, pluginId: result.pluginId, plugins: plugins.list() });
  });
  api.post("/plugins/:id/reload", async (c) => {
    await plugins.reload(c.req.param("id"));
    persistPlugins(db, plugins);
    return c.json({ ok: true, plugins: plugins.list() });
  });
  api.post("/plugins/:id/toggle", async (c) => {
    const id = c.req.param("id");
    const body = (await c.req.json().catch(() => null)) as { enabled?: boolean } | null;
    const current = plugins.list().find((plugin) => plugin.manifest.id === id);
    if (!current) {
      return c.json({ error: "plugin not found" }, 404);
    }
    const next = body?.enabled ?? !current.enabled;
    const disabled = new Set(
      (db.get<{ value: string }>("SELECT value FROM settings WHERE key = 'disabledPlugins'")?.value
        ? (JSON.parse(db.get<{ value: string }>("SELECT value FROM settings WHERE key = 'disabledPlugins'")!.value) as string[])
        : [])
    );
    if (next) {
      disabled.delete(id);
    } else {
      disabled.add(id);
    }
    db.run(
      "INSERT INTO settings (key, value) VALUES ('disabledPlugins', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      JSON.stringify([...disabled])
    );
    plugins.setDisabled(id, !next);
    await plugins.reload(id);
    persistPlugins(db, plugins);
    return c.json({ ok: true, plugins: plugins.list() });
  });
  api.delete("/plugins/:id", async (c) => {
    const ok = await plugins.remove(c.req.param("id"));
    persistPlugins(db, plugins);
    return ok ? c.json({ ok: true }) : c.json({ error: "plugin not found" }, 404);
  });

  // ---------- 提供者 ----------
  api.get("/providers", (c) => {
    invalidateConfigCache();
    loadDotEnv(deps.cwd);
    const config = appConfig(deps.cwd);
    const activeProfile = profileEnvironment();
    const selection = providersFor();
    const capabilities = ["text", "image", "video", "speech", "music", "vision"] as const;
    const providers = Object.entries(config.providers).map(([id, provider]) => ({
      id,
      type: provider.type,
      capability: provider.capability,
      vendor: provider.vendor,
      enabled: provider.enabled !== false,
      model: provider.model,
      modelEnv: provider.modelEnv,
      apiKeyEnv: provider.apiKeyEnv,
      keyConfigured: provider.apiKeyEnv ? Boolean(process.env[provider.apiKeyEnv]) : undefined,
      pricing: provider.pricing,
      description: provider.description
    }));
    return c.json({
      activeEnv: activeProfile,
      defaults: config.defaults,
      profiles: config.profiles,
      providers,
      active: Object.fromEntries(
        capabilities.map((cap) => {
          const provider = selection[cap];
          return [cap, provider ? { id: provider.id, remote: provider.isRemote } : null];
        })
      )
    });
  });
  api.post("/providers/test", async (c) => {
    invalidateConfigCache();
    loadDotEnv(deps.cwd);
    const config = appConfig(deps.cwd);
    const body = (await c.req.json().catch(() => null)) as { profile?: string; live?: boolean } | null;
    const results = await testProviders(config, body?.profile, body?.live === true);
    return c.json({ results });
  });
  api.post("/providers/secrets", async (c) => {
    // 允许在设置页写密钥：写入 data/secrets.env（0600）并注入当前进程环境
    const body = (await c.req.json().catch(() => null)) as { key?: string; value?: string } | null;
    if (!body?.key || !/^[A-Z0-9_]+$/.test(body.key)) {
      return c.json({ error: "invalid key name" }, 400);
    }
    const { mkdirSync, writeFileSync, readFileSync, existsSync: exists } = await import("node:fs");
    const { join } = await import("node:path");
    const dataDir = join(deps.cwd, "data");
    mkdirSync(dataDir, { recursive: true });
    const secretsPath = join(dataDir, "secrets.env");
    const lines = exists(secretsPath) ? readFileSync(secretsPath, "utf8").split(/\r?\n/).filter(Boolean) : [];
    const filtered = lines.filter((line) => !line.startsWith(`${body.key}=`));
    filtered.push(`${body.key}=${body.value ?? ""}`);
    writeFileSync(secretsPath, `${filtered.join("\n")}\n`, { encoding: "utf8", mode: 0o600 });
    if (body.value) {
      process.env[body.key] = body.value;
    } else {
      delete process.env[body.key];
    }
    invalidateConfigCache();
    return c.json({ ok: true });
  });

  // ---------- 设置 / 成本 ----------
  api.get("/settings", (c) => c.json({ settings: runs.settings() }));
  api.put("/settings", async (c) => {
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body) {
      return c.json({ error: "invalid body" }, 400);
    }
    for (const [key, value] of Object.entries(body)) {
      if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
        runs.setSetting(key, value);
      }
    }
    return c.json({ settings: runs.settings() });
  });
  api.get("/costs", (c) => {
    const total = db.get<{ total: number }>("SELECT COALESCE(SUM(usd), 0) AS total FROM costs")?.total ?? 0;
    const byProvider = db.all<Record<string, unknown>>(
      "SELECT provider, unit, SUM(amount) AS amount, SUM(usd) AS usd, COUNT(*) AS calls FROM costs GROUP BY provider, unit ORDER BY usd DESC"
    );
    const recent = db.all<Record<string, unknown>>("SELECT * FROM costs ORDER BY id DESC LIMIT 50");
    return c.json({ totalUsd: total, byProvider, recent });
  });

  return api;
}

/**
 * 功能：把当前插件列表持久化进 plugins 表（供重启后展示/排查）。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
function persistPlugins(db: Db, plugins: PluginHost): void {
  const now = new Date().toISOString();
  for (const plugin of plugins.list()) {
    db.run(
      "INSERT INTO plugins (id, name, version, dir, kind, enabled, status, error, manifest_json, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET name=excluded.name, version=excluded.version, dir=excluded.dir, kind=excluded.kind, enabled=excluded.enabled, status=excluded.status, error=excluded.error, manifest_json=excluded.manifest_json, updated_at=excluded.updated_at",
      plugin.manifest.id,
      plugin.manifest.name,
      plugin.manifest.version,
      plugin.dir,
      plugin.kind,
      plugin.enabled ? 1 : 0,
      plugin.status,
      plugin.error ?? null,
      JSON.stringify(plugin.manifest),
      now
    );
  }
}
