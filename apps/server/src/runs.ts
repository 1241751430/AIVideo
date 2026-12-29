/**
 * @file runs.ts
 * @author zhangbaohong
 * @date 2026-12-28
 * @description 运行服务：持久化队列（可配并发、启动恢复）、图执行调度、节点执行记录与事件流落库、SSE 订阅与重放、取消与重试、成本记账。
 * @see https://github.com/1241751430/AIVideo.git
 */
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  executeWorkflow,
  normalizeWorkflow,
  validateWorkflow,
  type ExecutionCache,
  type NodeDefinition,
  type NodeOutputValues,
  type RunEvent,
  type UsageRecord,
  type Workflow
} from "@aivideo/graph";
import { appConfig, invalidateConfigCache, profileEnvironment, providersFor } from "@aivideo/plugins-core";
import { loadDotEnv } from "@aivideo/core";
import type { Db } from "./db.js";
import type { CasStore } from "./artifacts.js";
import type { NodeRegistry } from "./registry.js";

export interface RunRow {
  id: string;
  workflow_id: string | null;
  workflow_json: string;
  inputs_json: string | null;
  profile: string | null;
  target_json: string | null;
  status: string;
  created_at: string;
  finished_at: string | null;
  error: string | null;
}

export interface NodeExecutionRow {
  run_id: string;
  node_id: string;
  node_type: string;
  status: string;
  cache_key: string | null;
  started_at: string | null;
  finished_at: string | null;
  output_json: string | null;
  error: string | null;
  cost_usd: number;
}

export interface RunListItem {
  id: string;
  workflowId: string | null;
  workflowName: string;
  status: string;
  createdAt: string;
  finishedAt: string | null;
  error: string | null;
  costUsd: number;
  nodeCount: number;
}

export interface CreateRunInput {
  workflow?: Workflow;
  workflowId?: string;
  /** 节点参数覆盖：{ nodeId: { theme: "…" } }，合并进节点 values 后落盘。 */
  inputs?: Record<string, Record<string, unknown>>;
  profile?: string;
  targetNodeIds?: string[];
  /** 分步确认模式：每个节点执行前暂停，等待 POST /api/runs/:id/confirm 放行。 */
  guided?: boolean;
}

/** 事件订阅回调。 */
export type RunEventSink = (event: RunEvent, seq: number, at: string) => void;

interface ActiveRun {
  runId: string;
  controller: AbortController;
}

/**
 * 运行服务：内存队列 + SQLite 持久化 + 图内核执行。
 * 并发模型：同一时刻最多 `settings.concurrency`（默认 1）个 run 在跑，图内并发默认 4。
 */
export class RunService {
  private readonly queue: string[] = [];
  private readonly active = new Map<string, ActiveRun>();
  private readonly sinks = new Map<string, Set<RunEventSink>>();
  private readonly seqByRun = new Map<string, number>();
  private maxConcurrent: number;
  private readonly graphConcurrency: number;
  /** 分步确认：runId → 按到达顺序排队等待确认的节点（空数组/无记录表示没有节点在等确认）。 */
  private readonly pendingReviews = new Map<string, Array<{ nodeId: string; resolve: (approved: boolean) => void }>>();

  /**
   * 功能：构造运行服务：打开配置、准备目录、恢复未完成 run。
   * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
   */
  constructor(
    private readonly deps: {
      cwd: string;
      db: Db;
      cas: CasStore;
      registry: NodeRegistry;
      workRoot: string;
    }
  ) {
    this.maxConcurrent = 1;
    this.graphConcurrency = Number(process.env.AIVIDEO_GRAPH_CONCURRENCY) || 4;
    // settings() 会同步并发上限，确保构造期就按库里的值调度。
    this.settings();
  }

  /**
   * 功能：读取服务设置（key/value）。
   * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
   */
  settings(): Record<string, string> {
    const rows = this.deps.db.all<{ key: string; value: string }>("SELECT key, value FROM settings");
    const next = Object.fromEntries(rows.map((row) => [row.key, row.value]));
    // 并发设置随时可改：每次读取都同步到调度器，并试着拉起排队中的 run。
    this.maxConcurrent = Math.max(1, Number(next.concurrency) || 1);
    return next;
  }

  /**
   * 功能：写入一项设置（数字/布尔统一转字符串）。
   * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
   */
  setSetting(key: string, value: unknown): void {
    this.deps.db.run(
      "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      key,
      typeof value === "string" ? value : JSON.stringify(value)
    );
    // 改并发后立即按新上限调度（调大后排队中的 run 马上能跑起来）。
    this.settings();
    this.pump();
  }

  /**
   * 功能：创建 run：把工作流（含参数覆盖）落盘并放进入队；会先做一次校验，有错误直接抛出。
   * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
   */
  createRun(input: CreateRunInput): RunRow {
    let workflow: Workflow | null = null;
    if (input.workflow) {
      workflow = normalizeWorkflow(input.workflow);
    } else if (input.workflowId) {
      const row = this.deps.db.get<{ json: string }>("SELECT json FROM workflows WHERE id = ?", input.workflowId);
      if (!row) {
        throw new Error(`工作流不存在：${input.workflowId}`);
      }
      workflow = normalizeWorkflow(JSON.parse(row.json) as Workflow);
    }
    if (!workflow) {
      throw new Error("缺少 workflow 或 workflowId");
    }
    if (input.inputs) {
      workflow = {
        ...workflow,
        nodes: workflow.nodes.map((node) => {
          const patch = input.inputs?.[node.id];
          return patch ? { ...node, values: { ...(node.values ?? {}), ...patch } } : node;
        })
      };
    }
    const diagnostics = validateWorkflow(workflow, this.deps.registry.definitionMap()).filter((d) => d.severity === "error");
    if (diagnostics.length > 0) {
      throw new Error(`工作流校验失败：${diagnostics.map((d) => d.message).join("；")}`);
    }
    const id = randomUUID();
    const now = new Date().toISOString();
    const targetMeta = {
      ...(input.targetNodeIds ? { targetNodeIds: input.targetNodeIds } : {}),
      ...(input.guided ? { guided: true } : {})
    };
    this.deps.db.run(
      "INSERT INTO runs (id, workflow_id, workflow_json, inputs_json, profile, target_json, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      id,
      workflow.id,
      JSON.stringify(workflow),
      input.inputs ? JSON.stringify(input.inputs) : null,
      input.profile ?? null,
      Object.keys(targetMeta).length > 0 ? JSON.stringify(targetMeta) : null,
      "queued",
      now
    );
    this.queue.push(id);
    this.pump();
    return this.getRunRow(id)!;
  }

  /**
   * 功能：按 id 取 run 原始行。
   * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
   */
  getRunRow(id: string): RunRow | undefined {
    return this.deps.db.get<RunRow>("SELECT * FROM runs WHERE id = ?", id);
  }

  /**
   * 功能：按 id 取运行详情（行 + 节点执行记录 + 事件数 + 成本合计）。
   * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
   */
  getRunDetail(id: string): Record<string, unknown> | null {
    const row = this.getRunRow(id);
    if (!row) {
      return null;
    }
    const executions = this.deps.db.all<NodeExecutionRow>("SELECT * FROM node_executions WHERE run_id = ? ORDER BY rowid", id);
    const cost = this.deps.db.get<{ total: number }>("SELECT COALESCE(SUM(cost_usd), 0) AS total FROM node_executions WHERE run_id = ?", id);
    const costs = this.deps.db.all<Record<string, unknown>>("SELECT * FROM costs WHERE run_id = ? ORDER BY id", id);
    const workflow = JSON.parse(row.workflow_json) as Workflow;
    return {
      id: row.id,
      workflowId: row.workflow_id,
      workflow,
      profile: row.profile,
      status: row.status,
      createdAt: row.created_at,
      finishedAt: row.finished_at,
      error: row.error,
      costUsd: cost?.total ?? 0,
      costs,
      executions: executions.map((exec) => ({
        nodeId: exec.node_id,
        nodeType: exec.node_type,
        status: exec.status,
        cacheKey: exec.cache_key,
        startedAt: exec.started_at,
        finishedAt: exec.finished_at,
        error: exec.error,
        costUsd: exec.cost_usd,
        output: exec.output_json ? JSON.parse(exec.output_json) : null
      })),
      queuePosition: this.queue.indexOf(id) >= 0 ? this.queue.indexOf(id) + 1 : undefined,
      pendingReviewNode: this.pendingReviewNode(id)
    };
  }

  /**
   * 功能：列出运行历史（按创建时间倒序，带工作流名、成本、节点数）。
   * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
   */
  listRuns(limit = 100): RunListItem[] {
    const rows = this.deps.db.all<RunRow>("SELECT * FROM runs ORDER BY created_at DESC LIMIT ?", limit);
    return rows.map((row) => {
      let name = "未命名工作流";
      try {
        name = (JSON.parse(row.workflow_json) as Workflow).name;
      } catch {
        // 忽略解析失败
      }
      const cost = this.deps.db.get<{ total: number }>("SELECT COALESCE(SUM(cost_usd), 0) AS total FROM node_executions WHERE run_id = ?", row.id);
      const count = this.deps.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM node_executions WHERE run_id = ?", row.id);
      return {
        id: row.id,
        workflowId: row.workflow_id,
        workflowName: name,
        status: row.status,
        createdAt: row.created_at,
        finishedAt: row.finished_at,
        error: row.error,
        costUsd: cost?.total ?? 0,
        nodeCount: count?.n ?? 0
      };
    });
  }

  /**
   * 功能：订阅某个 run 的实时事件；先回放 lastEventId 之后的历史事件（来自 run_events 表）。
   * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
   */
  subscribe(runId: string, lastEventId: number, sink: RunEventSink): () => void {
    const history = this.deps.db.all<{ seq: number; at: string; type: string; data_json: string }>(
      "SELECT seq, at, type, data_json FROM run_events WHERE run_id = ? AND seq > ? ORDER BY seq",
      runId,
      lastEventId
    );
    for (const item of history) {
      try {
        sink(JSON.parse(item.data_json) as RunEvent, item.seq, item.at);
      } catch {
        // 忽略坏事件
      }
    }
    let set = this.sinks.get(runId);
    if (!set) {
      set = new Set();
      this.sinks.set(runId, set);
    }
    set.add(sink);
    return () => {
      set?.delete(sink);
    };
  }

  /**
   * 功能：追加事件：写 run_events + 内存序号 + 推给订阅者。
   * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
   */
  private emit(runId: string, event: RunEvent): void {
    let seq = this.seqByRun.get(runId);
    if (seq === undefined) {
      const row = this.deps.db.get<{ maxSeq: number | null }>("SELECT MAX(seq) AS maxSeq FROM run_events WHERE run_id = ?", runId);
      seq = row?.maxSeq ?? 0;
    }
    seq += 1;
    this.seqByRun.set(runId, seq);
    const at = new Date().toISOString();
    this.deps.db.run(
      "INSERT OR REPLACE INTO run_events (run_id, seq, at, type, data_json) VALUES (?, ?, ?, ?, ?)",
      runId,
      seq,
      at,
      event.type,
      JSON.stringify(event)
    );
    for (const sink of this.sinks.get(runId) ?? []) {
      try {
        sink(event, seq, at);
      } catch {
        // 单个订阅者出错不影响其他订阅者
      }
    }
  }

  /**
   * 功能：调度循环：在并发上限内取队首 run 执行，结束后继续。
   * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
   */
  private pump(): void {
    while (this.active.size < this.maxConcurrent && this.queue.length > 0) {
      const runId = this.queue.shift()!;
      const controller = new AbortController();
      this.active.set(runId, { runId, controller });
      void this.executeRun(runId, controller.signal).finally(() => {
        this.active.delete(runId);
        this.pump();
      });
    }
  }

  /**
   * 功能：重试失败节点：对该 run 重新入队（原有成功节点命中缓存，只重跑失败与下游节点）。
   * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
   */
  retryRun(runId: string): boolean {
    const row = this.getRunRow(runId);
    if (!row) {
      return false;
    }
    if (this.active.has(runId) || this.queue.includes(runId)) {
      return false;
    }
    const failed = this.deps.db.all<{ node_id: string }>("SELECT node_id FROM node_executions WHERE run_id = ? AND status = 'failed'", runId);
    const forceList = failed.map((item) => item.node_id);
    // 保留上一轮的运行参数（目标节点 / 分步确认），只换强制重跑的节点；此前把整段 target_json 当成 targetNodeIds 塞进新对象，重试后会丢掉 guided 且 targetNodeIds 变成套娃对象。
    const previous = row.target_json
      ? (JSON.parse(row.target_json) as { targetNodeIds?: string[]; guided?: boolean })
      : {};
    this.deps.db.run(
      "UPDATE runs SET status = 'queued', error = NULL, finished_at = NULL, target_json = ? WHERE id = ?",
      JSON.stringify({
        ...(previous.targetNodeIds ? { targetNodeIds: previous.targetNodeIds } : {}),
        ...(previous.guided ? { guided: previous.guided } : {}),
        forceNodeIds: forceList
      }),
      runId
    );
    this.queue.push(runId);
    this.pump();
    return true;
  }

  /**
   * 功能：分步确认放行/拒绝：唤醒队首等待确认的节点；返回 true 表示成功唤醒，false 表示当前没有等待中的确认。
   * 图内并发 >1 时可能有多个节点同时在等确认，按到达顺序逐个处理。
   * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
   */
  confirmRun(runId: string, approved: boolean): boolean {
    const queue = this.pendingReviews.get(runId);
    const pending = queue?.shift();
    if (!queue || !pending) {
      return false;
    }
    if (queue.length === 0) {
      this.pendingReviews.delete(runId);
    }
    pending.resolve(approved);
    return true;
  }

  /**
   * 功能：查询某 run 当前（队首）等待确认的节点 id（无则 null）。
   * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
   */
  pendingReviewNode(runId: string): string | null {
    return this.pendingReviews.get(runId)?.[0]?.nodeId ?? null;
  }

  /**
   * 功能：以「未通过」唤醒某 run 全部等待确认的节点（取消/关闭时用，避免执行器挂在 await 上）。
   * @author zhangbaohong  @date 2026-12-29  @see https://github.com/1241751430/AIVideo.git
   */
  private rejectPendingReviews(runId: string): void {
    const queue = this.pendingReviews.get(runId);
    this.pendingReviews.delete(runId);
    for (const pending of queue ?? []) {
      pending.resolve(false);
    }
  }

  /**
   * 功能：取消 run：在排队则移出队列，在跑则触发 AbortSignal；状态落为 cancelled。
   * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
   */
  cancelRun(runId: string): boolean {
    const row = this.getRunRow(runId);
    if (!row) {
      return false;
    }
    const queueIndex = this.queue.indexOf(runId);
    if (queueIndex >= 0) {
      this.queue.splice(queueIndex, 1);
      this.deps.db.run("UPDATE runs SET status = 'cancelled', finished_at = ? WHERE id = ?", new Date().toISOString(), runId);
      return true;
    }
    const active = this.active.get(runId);
    if (active) {
      // 若正在等人工确认，先全部以「未通过」唤醒，让执行器走取消分支而不是挂在 await 上。
      this.rejectPendingReviews(runId);
      active.controller.abort();
      return true;
    }
    return false;
  }

  /**
   * 功能：删除 run 记录（不删产物，产物在 CAS 供其他引用复用）。
   * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
   */
  deleteRun(runId: string): boolean {
    if (this.active.has(runId) || this.queue.includes(runId)) {
      return false;
    }
    const row = this.getRunRow(runId);
    if (!row) {
      return false;
    }
    for (const table of ["node_executions", "run_events", "costs", "runs"]) {
      const column = table === "runs" ? "id" : "run_id";
      this.deps.db.run(`DELETE FROM ${table} WHERE ${column} = ?`, runId);
    }
    return true;
  }

  /**
   * 功能：执行一次 run：装配执行宿主（定义/执行器/缓存/环境指纹/预算闸门/产物/用量），跑完后落库状态。
   * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
   */
  private async executeRun(runId: string, signal: AbortSignal): Promise<void> {
    const row = this.getRunRow(runId);
    if (!row) {
      return;
    }
    const workflow = JSON.parse(row.workflow_json) as Workflow;
    const targetMeta = row.target_json
      ? (JSON.parse(row.target_json) as { targetNodeIds?: string[]; forceNodeIds?: string[]; guided?: boolean })
      : {};
    this.deps.db.run("UPDATE runs SET status = 'running', error = NULL, finished_at = NULL WHERE id = ?", runId);
    this.deps.db.run("DELETE FROM node_executions WHERE run_id = ?", runId);
    this.deps.db.run("DELETE FROM costs WHERE run_id = ?", runId);
    this.seqByRun.delete(runId);

    // 每次 run 前重新加载 .env 与配置（设置页可能刚改过密钥/模型）。
    invalidateConfigCache();
    loadDotEnv(this.deps.cwd);
    const cache: ExecutionCache = {
      get: async (key) => {
        const hit = this.deps.db.get<{ output_json: string }>("SELECT output_json FROM cache WHERE key = ?", key);
        return hit ? (JSON.parse(hit.output_json) as NodeOutputValues) : null;
      },
      set: async (key, outputs) => {
        this.deps.db.run(
          "INSERT INTO cache (key, output_json, created_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET output_json = excluded.output_json, created_at = excluded.created_at",
          key,
          JSON.stringify(outputs),
          new Date().toISOString()
        );
      }
    };

    const definitions = this.deps.registry.definitionMap();
    const startedAt = new Map<string, string>();
    const finishedAt = new Map<string, string>();
    const costsByNode = new Map<string, number>();

    /** 计算并写入一次用量到 costs 表与节点成本累计。 */
    const recordUsage = (nodeId: string, usage: UsageRecord): void => {
      const config = appConfig();
      const providerConfig = config.providers[usage.provider];
      const pricing = providerConfig?.pricing;
      const usd = pricing?.perUnitUsd ? pricing.perUnitUsd * usage.amount : 0;
      this.deps.db.run(
        "INSERT INTO costs (run_id, node_id, provider, model, unit, amount, usd, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        runId,
        nodeId,
        usage.provider,
        providerConfig?.model ?? null,
        usage.unit,
        usage.amount,
        usd,
        new Date().toISOString()
      );
      costsByNode.set(nodeId, (costsByNode.get(nodeId) ?? 0) + usd);
    };

    const sink: RunEventSink = (event) => {
      switch (event.type) {
        case "node.started": {
          startedAt.set(event.nodeId, new Date().toISOString());
          this.deps.db.run(
            "INSERT INTO node_executions (run_id, node_id, node_type, status, started_at) VALUES (?, ?, ?, 'running', ?) ON CONFLICT(run_id, node_id) DO UPDATE SET status='running', node_type=excluded.node_type, started_at=excluded.started_at, error=NULL, cache_key=NULL, output_json=NULL, finished_at=NULL",
            runId,
            event.nodeId,
            event.nodeType,
            new Date().toISOString()
          );
          break;
        }
        case "node.finished": {
          finishedAt.set(event.nodeId, new Date().toISOString());
          this.deps.db.run(
            "INSERT INTO node_executions (run_id, node_id, node_type, status, started_at, finished_at, output_json, cost_usd) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(run_id, node_id) DO UPDATE SET status=excluded.status, started_at=COALESCE(node_executions.started_at, excluded.started_at), finished_at=excluded.finished_at, output_json=excluded.output_json, error=NULL, cost_usd=excluded.cost_usd",
            runId,
            event.nodeId,
            workflow.nodes.find((n) => n.id === event.nodeId)?.type ?? "unknown",
            event.cached ? "cached" : "done",
            startedAt.get(event.nodeId) ?? new Date().toISOString(),
            new Date().toISOString(),
            JSON.stringify(event.output ?? {}),
            costsByNode.get(event.nodeId) ?? 0
          );
          break;
        }
        case "node.failed": {
          this.deps.db.run(
            "INSERT INTO node_executions (run_id, node_id, node_type, status, started_at, finished_at, error, cost_usd) VALUES (?, ?, ?, 'failed', ?, ?, ?, ?) ON CONFLICT(run_id, node_id) DO UPDATE SET status='failed', finished_at=excluded.finished_at, error=excluded.error, cost_usd=excluded.cost_usd",
            runId,
            event.nodeId,
            workflow.nodes.find((n) => n.id === event.nodeId)?.type ?? "unknown",
            startedAt.get(event.nodeId) ?? new Date().toISOString(),
            new Date().toISOString(),
            event.error,
            costsByNode.get(event.nodeId) ?? 0
          );
          break;
        }
        case "node.skipped": {
          this.deps.db.run(
            "INSERT INTO node_executions (run_id, node_id, node_type, status, error) VALUES (?, ?, ?, 'skipped', ?) ON CONFLICT(run_id, node_id) DO UPDATE SET status='skipped', error=excluded.error",
            runId,
            event.nodeId,
            workflow.nodes.find((n) => n.id === event.nodeId)?.type ?? "unknown",
            event.reason
          );
          break;
        }
        default:
          break;
      }
    };

    // 预算闸门：付费节点执行前检查设置里的 budgetUsd（按月累计，<=0 表示不限）。
    const beforeRemote = async (nodeId: string, def: NodeDefinition): Promise<void> => {
      const settings = this.settings();
      const budget = Number(settings.budgetUsd ?? 0);
      if (!Number.isFinite(budget) || budget <= 0) {
        return;
      }
      const monthStart = `${new Date().toISOString().slice(0, 7)}-01T00:00:00.000Z`;
      const spent =
        this.deps.db.get<{ total: number }>("SELECT COALESCE(SUM(usd), 0) AS total FROM costs WHERE at >= ?", monthStart)?.total ?? 0;
      const runCost = [...costsByNode.values()].reduce((sum, item) => sum + item, 0);
      if (spent + runCost >= budget) {
        throw new Error(`预算已用尽：已记账 $${(spent + runCost).toFixed(4)} ≥ 预算 $${budget.toFixed(2)}；付费节点 ${def.title}（${nodeId}）被拦截`);
      }
    };

    let status: string = "done";
    let error: string | undefined;
    try {
      const result = await executeWorkflow(
        workflow,
        {
          definitions,
          resolveExecutor: (type) => this.deps.registry.executor(type),
          cache,
          environment: profileEnvironment(row.profile ?? undefined),
          beforeRemote,
          review: targetMeta.guided
            ? (nodeId: string, def: NodeDefinition) =>
                new Promise<boolean>((resolveReview) => {
                  // 等待确认：按到达顺序排队（图内并发时可能多个节点同时等确认）；
                  // 状态标 waiting（前端看到 node.review 事件弹确认条）；取消/关闭时由 rejectPendingReviews 唤醒。
                  const queue = this.pendingReviews.get(runId) ?? [];
                  queue.push({ nodeId, resolve: resolveReview });
                  this.pendingReviews.set(runId, queue);
                  this.deps.db.run("UPDATE runs SET status = 'waiting' WHERE id = ?", runId);
                }).finally(() => {
                  // 队列清空才回到 running：其他节点可能还在等确认。
                  if (!this.pendingReviews.has(runId)) {
                    this.deps.db.run("UPDATE runs SET status = 'running' WHERE id = ? AND status = 'waiting'", runId);
                  }
                })
            : undefined,
          reviewAll: targetMeta.guided === true,
          workRoot: this.deps.workRoot,
          concurrency: this.graphConcurrency,
          getEnv: (name) => process.env[name],
          profile: row.profile ?? undefined,
          reportUsage: recordUsage,
          artifacts: this.deps.cas
        },
        {
          runId,
          ...(targetMeta.targetNodeIds ? { targetNodeIds: targetMeta.targetNodeIds } : {}),
          ...(targetMeta.forceNodeIds ? { forceNodeIds: new Set(targetMeta.forceNodeIds) } : {}),
          signal,
          onEvent: (event) => {
            sink(event, 0, new Date().toISOString());
            this.emit(runId, event);
          }
        }
      );
      status = result.status;
      error = result.error;
      for (const [nodeId, outcome] of Object.entries(result.outcomes)) {
        this.deps.db.run(
          "UPDATE node_executions SET cost_usd = ? WHERE run_id = ? AND node_id = ?",
          costsByNode.get(nodeId) ?? 0,
          runId,
          nodeId
        );
        void outcome;
      }
    } catch (thrown) {
      status = signal.aborted ? "cancelled" : "failed";
      error = thrown instanceof Error ? thrown.message : String(thrown);
    }
    this.rejectPendingReviews(runId);
    this.deps.db.run(
      "UPDATE runs SET status = ?, finished_at = ?, error = ? WHERE id = ?",
      status,
      new Date().toISOString(),
      error ?? null,
      runId
    );
    // 运行结束即清理本次 run 的临时工作目录：产物已进 CAS，留在 data/work 只会持续吃盘。
    try {
      rmSync(join(this.deps.workRoot, runId), { recursive: true, force: true });
    } catch {
      // 清理失败不影响状态落库
    }
  }

  /**
   * 功能：启动恢复：把上次进程退出时仍处于 queued/running 的 run 重新入队（缓存让已完成节点跳过）。
   * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
   */
  recover(): void {
    const rows = this.deps.db.all<{ id: string }>("SELECT id FROM runs WHERE status IN ('queued', 'running', 'waiting') ORDER BY created_at");
    for (const row of rows) {
      if (!this.queue.includes(row.id) && !this.active.has(row.id)) {
        this.deps.db.run("UPDATE runs SET status = 'queued' WHERE id = ?", row.id);
        this.queue.push(row.id);
      }
    }
    this.pump();
  }

  /**
   * 功能：优雅关闭：中止全部在跑 run 并等待其落库（超时上限）。
   * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
   */
  async shutdown(timeoutMs = 10_000): Promise<void> {
    for (const [runId, active] of this.active) {
      // 正在等人工确认的 run 先全部唤醒（拒绝），否则 abort 后仍挂在 review 的 await 上。
      this.rejectPendingReviews(runId);
      active.controller.abort();
    }
    const deadline = Date.now() + timeoutMs;
    while (this.active.size > 0 && Date.now() < deadline) {
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
    }
  }

  /** 当前执行中的 run id 集合（供状态接口展示）。 */
  activeRunIds(): string[] {
    return [...this.active.keys()];
  }
}

/** 供路由使用：把 run 工作目录定位到 data/work。 */
export function runWorkRoot(cwd: string): string {
  return join(resolve(cwd), "data", "work");
}

/** 供插件节点使用：确保 provider 配置/选择可见（间接引用避免未使用告警）。 */
export function providersReady(): boolean {
  void providersFor();
  return true;
}
