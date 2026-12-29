/**
 * @file execute.ts
 * @author zhangbaohong
 * @date 2026-12-28
 * @description 图执行器：求目标祖先闭包、按依赖并发调度、内容寻址缓存、事件流、取消与失败隔离。节点失败只影响其下游。
 * @see https://github.com/1241751430/AIVideo.git
 */

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { cacheKeyFor } from "./cache.js";
import { ancestorClosure } from "./validate.js";
import type {
  NodeContext,
  NodeDefinition,
  NodeExecutor,
  NodeOutputValues,
  RunEvent,
  Workflow
} from "./types.js";

export interface ExecutionCache {
  get(key: string): Promise<NodeOutputValues | null>;
  set(key: string, outputs: NodeOutputValues): Promise<void>;
}

export interface ExecutorHost {
  definitions: Map<string, NodeDefinition>;
  /** 取某个节点类型的执行器（内置 TS / 插件 TS / Python 桥）。 */
  resolveExecutor(nodeType: string): NodeExecutor | undefined;
  cache?: ExecutionCache;
  /** 外部环境指纹（如生效 provider profile 的 id + 模型），参与缓存键。 */
  environment?: string;
  /** 付费节点执行前的闸门（预算/确认）；抛错即中止该节点。 */
  beforeRemote?: (nodeId: string, def: NodeDefinition) => Promise<void>;
  /**
   * 人工确认闸门（flags.review）：返回 false 时该节点跳过并连带跳过其下游。
   * 没有提供时视为自动通过。
   */
  review?: (nodeId: string, def: NodeDefinition) => Promise<boolean>;
  /**
   * 为 true 时每个节点执行前都走 `review`（分步确认），不必逐个节点标 `review: true`；
   * 只在 `review` 已提供时生效。命中缓存的节点不进闸门（缓存节点不产生副作用）。
   */
  reviewAll?: boolean;
  /** 每个节点独占工作目录的根。 */
  workRoot: string;
  concurrency?: number;
  getEnv?: (name: string) => string | undefined;
  /** 本次运行使用的 provider profile（透传到节点上下文）。 */
  profile?: string;
  /** 用量上报回调（成本账本）。 */
  reportUsage?: (nodeId: string, usage: import("./types.js").UsageRecord) => void;
  /** 产物存储（内容寻址）。 */
  artifacts?: import("./types.js").ArtifactStore;
}

export interface ExecuteOptions {
  runId: string;
  /** 目标节点；缺省为所有输出节点（flags.isOutput）。 */
  targetNodeIds?: string[];
  /** 这些节点绕过缓存强制重跑（重试失败节点用），其祖先仍走缓存。 */
  forceNodeIds?: Set<string>;
  signal?: AbortSignal;
  onEvent?: (event: RunEvent) => void;
}

export interface NodeOutcome {
  nodeId: string;
  nodeType: string;
  status: "done" | "cached" | "failed" | "skipped";
  output?: NodeOutputValues;
  error?: string;
  cacheKey?: string;
}

export interface RunResult {
  status: "done" | "failed" | "cancelled";
  outcomes: Record<string, NodeOutcome>;
  /** 目标节点的输出，按 nodeId 索引。 */
  outputs: Record<string, NodeOutputValues>;
  error?: string;
}

/**
 * 功能：依据工作流确定本次要执行的目标节点：显式目标优先，否则取所有 isOutput 节点；都没有时取拓扑末端节点。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
export function resolveTargets(workflow: Workflow, definitions: Map<string, NodeDefinition>, explicit?: string[]): string[] {
  const nodeIds = new Set(workflow.nodes.map((node) => node.id));
  if (explicit && explicit.length > 0) {
    return explicit.filter((id) => nodeIds.has(id));
  }
  const outputs = workflow.nodes
    .filter((node) => definitions.get(node.type)?.flags?.isOutput)
    .map((node) => node.id);
  if (outputs.length > 0) {
    return outputs;
  }
  const hasOutgoing = new Set(workflow.edges.map((edge) => edge.from.node));
  const sinks = workflow.nodes.filter((node) => !hasOutgoing.has(node.id)).map((node) => node.id);
  return sinks.length > 0 ? sinks : workflow.nodes.map((node) => node.id);
}

/**
 * 功能：把节点输入端口解析为最终值：有连线的取上游输出，否则取字面值或端口默认值。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
function resolveInputs(
  workflow: Workflow,
  nodeId: string,
  def: NodeDefinition,
  values: Record<string, unknown>,
  outputs: Record<string, NodeOutputValues>
): Record<string, unknown> {
  const inputs: Record<string, unknown> = {};
  for (const port of def.inputs) {
    const edge = workflow.edges.find((item) => item.to.node === nodeId && item.to.port === port.name);
    if (edge) {
      const upstream = outputs[edge.from.node];
      inputs[port.name] = upstream?.[edge.from.port];
      continue;
    }
    if (values[port.name] !== undefined) {
      inputs[port.name] = values[port.name];
      continue;
    }
    if (port.default !== undefined) {
      inputs[port.name] = port.default;
    }
  }
  return inputs;
}

/**
 * 功能：执行整个工作流：构建依赖图 → 并发推进就绪节点 → 缓存/执行/失败隔离 → 汇总目标输出。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
export async function executeWorkflow(workflow: Workflow, host: ExecutorHost, options: ExecuteOptions): Promise<RunResult> {
  const emit = (event: RunEvent): void => {
    options.onEvent?.(event);
  };
  const nodeById = new Map(workflow.nodes.map((node) => [node.id, node]));
  const targets = resolveTargets(workflow, host.definitions, options.targetNodeIds);
  const scope = ancestorClosure(workflow, targets);
  const outcomes: Record<string, NodeOutcome> = {};
  const outputs: Record<string, NodeOutputValues> = {};
  const force = options.forceNodeIds ?? new Set<string>();
  const concurrency = Math.max(1, host.concurrency ?? 4);
  const signal = options.signal ?? new AbortController().signal;

  emit({ type: "run.started", runId: options.runId });

  /** 节点进入终态后调用：把跳过标记传播到未结算的下游，并解除它们对已跳过上游的依赖计数。 */
  const settle = (id: string, outcome: NodeOutcome): void => {
    if (outcomes[id]) {
      return;
    }
    outcomes[id] = outcome;
    const nexts = dependents.get(id) ?? [];
    for (const next of nexts) {
      if (outcomes[next]) {
        continue;
      }
      if (outcome.status === "failed" || outcome.status === "skipped") {
        // 上游失败/跳过：下游整体跳过（不再调度），并在记录中注明原因。
        emit({ type: "node.skipped", runId: options.runId, nodeId: next, reason: outcome.status === "failed" ? "上游失败" : "上游跳过" });
        settle(next, { nodeId: next, nodeType: nodeById.get(next)!.type, status: "skipped", error: outcome.error ?? "上游未产出" });
      }
    }
  };

  // 每个节点在本作用域内的依赖边与下游边。
  const deps = new Map<string, Set<string>>();
  const dependents = new Map<string, string[]>();
  for (const id of scope) {
    deps.set(id, new Set());
    dependents.set(id, []);
  }
  for (const edge of workflow.edges) {
    if (scope.has(edge.to.node) && scope.has(edge.from.node)) {
      deps.get(edge.to.node)!.add(edge.from.node);
      dependents.get(edge.from.node)!.push(edge.to.node);
    }
  }

  const pending = new Map<string, Promise<void>>();
  const inFlight = new Set<string>();
  const readyQueue: string[] = [];

  /** 收集就绪节点：所有依赖均已进入终态且自身未结算、不在途。 */
  const collectReady = (): void => {
    for (const id of scope) {
      if (outcomes[id] || inFlight.has(id) || readyQueue.includes(id)) {
        continue;
      }
      let ready = true;
      for (const dep of deps.get(id) ?? []) {
        if (!outcomes[dep]) {
          ready = false;
          break;
        }
      }
      if (ready) {
        readyQueue.push(id);
      }
    }
  };

  const runNode = async (id: string): Promise<void> => {
    const node = nodeById.get(id)!;
    const def = host.definitions.get(node.type);
    if (!def) {
      emit({ type: "node.failed", runId: options.runId, nodeId: id, error: `未知节点类型：${node.type}` });
      settle(id, { nodeId: id, nodeType: node.type, status: "failed", error: `未知节点类型：${node.type}` });
      return;
    }
    const executor = host.resolveExecutor(node.type);
    if (!executor) {
      const message = `节点 ${node.type} 没有可用执行器（插件未加载或不可用）`;
      emit({ type: "node.failed", runId: options.runId, nodeId: id, error: message });
      settle(id, { nodeId: id, nodeType: node.type, status: "failed", error: message });
      return;
    }
    const values = node.values ?? {};
    const inputs = resolveInputs(workflow, id, def, values, outputs);

    // 缓存判断在付费闸门之前：命中缓存的节点不花钱也不该再弹确认。
    const cacheable = def.flags?.cache !== false;
    const cacheKey = cacheKeyFor({
      nodeType: def.type,
      version: def.version,
      values,
      inputs,
      environment: host.environment
    });
    if (cacheable && !force.has(id) && host.cache) {
      const cached = await host.cache.get(cacheKey);
      if (cached) {
        outputs[id] = cached;
        emit({ type: "node.finished", runId: options.runId, nodeId: id, cached: true, output: cached });
        settle(id, { nodeId: id, nodeType: node.type, status: "cached", output: cached, cacheKey });
        return;
      }
    }

    if ((def.flags?.review || node.review || host.reviewAll) && host.review) {
      emit({ type: "node.review", runId: options.runId, nodeId: id, nodeType: node.type, title: def.title });
      const approved = await host.review(id, def);
      if (!approved) {
        emit({ type: "node.skipped", runId: options.runId, nodeId: id, reason: "人工确认未通过" });
        settle(id, { nodeId: id, nodeType: node.type, status: "skipped", error: "人工确认未通过" });
        return;
      }
    }
    if (def.flags?.remote && host.beforeRemote) {
      try {
        await host.beforeRemote(id, def);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        emit({ type: "node.failed", runId: options.runId, nodeId: id, error: message });
        settle(id, { nodeId: id, nodeType: node.type, status: "failed", error: message });
        return;
      }
    }

    emit({ type: "node.started", runId: options.runId, nodeId: id, nodeType: node.type });
    const workDir = join(host.workRoot, options.runId, id);
    mkdirSync(workDir, { recursive: true });
    const context: NodeContext = {
      runId: options.runId,
      nodeId: id,
      ...(host.profile ? { profile: host.profile } : {}),
      workDir,
      signal,
      log: (message) => emit({ type: "node.log", runId: options.runId, nodeId: id, message }),
      progress: (fraction) => emit({ type: "node.progress", runId: options.runId, nodeId: id, fraction: Math.max(0, Math.min(1, fraction)) }),
      reportUsage: host.reportUsage ? (usage) => host.reportUsage!(id, usage) : undefined,
      ...(host.artifacts ? { artifacts: host.artifacts } : {}),
      getEnv: host.getEnv ?? ((name) => process.env[name])
    };
    try {
      const result = await executor({ inputs, values, context });
      const normalized = result && typeof result === "object" ? result : {};
      outputs[id] = normalized;
      if (cacheable && host.cache) {
        await host.cache.set(cacheKey, normalized);
      }
      emit({ type: "node.finished", runId: options.runId, nodeId: id, cached: false, output: normalized });
      settle(id, { nodeId: id, nodeType: node.type, status: "done", output: normalized, cacheKey });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      emit({ type: "node.failed", runId: options.runId, nodeId: id, error: message });
      settle(id, { nodeId: id, nodeType: node.type, status: "failed", error: message });
    }
  };

  // 主调度循环：并发上限内推进就绪节点；取消/终态时给未结算节点补 skipped。
  while (true) {
    if (signal.aborted) {
      for (const id of scope) {
        if (!outcomes[id]) {
          settle(id, { nodeId: id, nodeType: nodeById.get(id)!.type, status: "skipped", error: "已取消" });
        }
      }
      break;
    }
    collectReady();
    while (inFlight.size < concurrency && readyQueue.length > 0) {
      const id = readyQueue.shift()!;
      inFlight.add(id);
      const promise = runNode(id)
        .catch((error) => {
          const message = error instanceof Error ? error.message : String(error);
          emit({ type: "node.failed", runId: options.runId, nodeId: id, error: message });
          settle(id, { nodeId: id, nodeType: nodeById.get(id)!.type, status: "failed", error: message });
        })
        .finally(() => {
          inFlight.delete(id);
          pending.delete(id);
        });
      pending.set(id, promise);
    }
    if (pending.size === 0) {
      if ([...scope].every((id) => Boolean(outcomes[id]))) {
        break;
      }
      // 既无在途也无就绪但仍有未结算节点：结构上不可能（有环会被校验拦截），兜底标记跳过防止死循环。
      for (const id of scope) {
        if (!outcomes[id]) {
          settle(id, { nodeId: id, nodeType: nodeById.get(id)!.type, status: "skipped", error: "依赖无法满足" });
        }
      }
      break;
    }
    await Promise.race([...pending.values()]);
  }
  await Promise.all([...pending.values()]);

  const targetOutputs: Record<string, NodeOutputValues> = {};
  for (const id of targets) {
    if (outputs[id]) {
      targetOutputs[id] = outputs[id]!;
    }
  }
  const targetFailed = targets.filter((id) => outcomes[id]?.status === "failed" || outcomes[id]?.status === "skipped" || !outcomes[id]);
  if (signal.aborted) {
    emit({ type: "run.cancelled", runId: options.runId });
    return { status: "cancelled", outcomes, outputs: targetOutputs };
  }
  if (targetFailed.length > 0) {
    const error = targetFailed.map((id) => outcomes[id]?.error || (outcomes[id]?.status === "skipped" ? `目标节点被跳过（${id}）` : "目标节点未执行")).filter(Boolean).join("；") || "目标节点失败";
    emit({ type: "run.failed", runId: options.runId, error });
    return { status: "failed", outcomes, outputs: targetOutputs, error };
  }
  emit({ type: "run.finished", runId: options.runId, outputs: targetOutputs });
  return { status: "done", outcomes, outputs: targetOutputs };
}
