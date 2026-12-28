/**
 * @file python-bridge.ts
 * @author zhangbaohong
 * @date 2026-12-28
 * @description Python 节点桥：每个 Python 插件一个常驻子进程，NDJSON JSON-RPC over stdio；媒体产物物化到 workDir 交换、结构化值内联。
 * @see https://github.com/1241751430/AIVideo.git
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import type { ArtifactRef, NodeContext, NodeDefinition, NodeExecutor, NodeOutputValues } from "@aivideo/graph";
import type { PluginManifest } from "./manifest.js";

const PROTOCOL_VERSION = 1;
const STARTUP_TIMEOUT_MS = 15_000;
const EXECUTE_TIMEOUT_MS = 30 * 60_000;

interface PendingRequest {
  resolve: (value: Record<string, unknown>) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
  onProgress?: (fraction: number) => void;
  onLog?: (message: string) => void;
}

/**
 * 功能：解析插件的 Python 解释器：优先插件私有 venv，其次环境变量 AIVIDEO_PYTHON，最后系统 python3。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
function pythonFor(pluginDir: string, venvsRoot: string, pluginId: string): string {
  const venvPython = join(venvsRoot, pluginId, "bin", "python");
  if (existsSync(venvPython)) {
    return venvPython;
  }
  return process.env.AIVIDEO_PYTHON || "python3";
}

/**
 * 功能：把输入端口里的产物引用物化为本地文件，结构化值保持 JSON 内联。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
async function prepareInputs(context: NodeContext, inputs: Record<string, unknown>): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(inputs)) {
    if (value && typeof value === "object" && typeof (value as ArtifactRef).id === "string" && typeof (value as ArtifactRef).mime === "string") {
      const ref = value as ArtifactRef;
      if (context.artifacts) {
        const dest = join(context.workDir, "py_inputs", name);
        const path = await context.artifacts.materialize(ref, dest, ref.name ?? undefined);
        out[name] = { path, mime: ref.mime, size: ref.size, name: ref.name ?? null, meta: ref.meta ?? {}, provenance: ref.provenance ?? null };
      } else {
        out[name] = { mime: ref.mime, size: ref.size };
      }
      continue;
    }
    // 媒体映射（shotId → ArtifactRef）与数组里的 ArtifactRef 也逐项物化。
    if (Array.isArray(value)) {
      out[name] = await Promise.all(
        value.map(async (item, index) => {
          if (item && typeof item === "object" && typeof (item as ArtifactRef).id === "string" && typeof (item as ArtifactRef).mime === "string" && context.artifacts) {
            const ref = item as ArtifactRef;
            const path = await context.artifacts.materialize(ref, join(context.workDir, "py_inputs", name), ref.name ?? undefined);
            void index;
            return { path, mime: ref.mime, size: ref.size, name: ref.name ?? null };
          }
          return item;
        })
      );
      continue;
    }
    out[name] = value;
  }
  return out;
}

/**
 * 功能：把 Python 返回的输出整理成图内核值：文件描述符（{path,mime}）吸入 CAS 变 ArtifactRef，其余保持原样。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
async function normalizeOutputs(context: NodeContext, outputs: Record<string, unknown>): Promise<NodeOutputValues> {
  const result: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(outputs)) {
    result[name] = await normalizeValue(context, value);
  }
  return result;
}

/**
 * 功能：递归归一化输出值中的媒体文件描述符为 ArtifactRef（支持对象/数组/映射）。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
async function normalizeValue(context: NodeContext, value: unknown): Promise<unknown> {
  if (Array.isArray(value)) {
    return Promise.all(value.map((item) => normalizeValue(context, item)));
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (typeof record.path === "string" && typeof record.mime === "string" && context.artifacts) {
      const path = resolve(context.workDir, record.path);
      if (!existsSync(path)) {
        throw new Error(`Python 节点返回的文件不存在：${path}`);
      }
      return context.artifacts.putFile(path, {
        kind: (record.kind as ArtifactRef["kind"]) ?? undefined,
        name: typeof record.name === "string" ? record.name : undefined,
        ...(record.meta && typeof record.meta === "object" ? { meta: record.meta as Record<string, unknown> } : {}),
        ...(record.provenance && typeof record.provenance === "object" ? { provenance: record.provenance as Record<string, unknown> } : {})
      });
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(record)) {
      out[k] = await normalizeValue(context, v);
    }
    return out;
  }
  return value;
}

/** 一个 Python 插件桥实例：常驻子进程 + 请求排队。 */
export class PythonBridge {
  private child: ChildProcessWithoutNullStreams | null = null;
  private buffer = "";
  private nextId = 1;
  private readonly pending = new Map<string, PendingRequest>();
  private readonly definitions: NodeDefinition[] = [];
  private readyPromise: Promise<NodeDefinition[]> | null = null;

  /**
   * 功能：构造桥实例：记录插件目录、模块与解释器（venv 优先）。
   * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
   */
  constructor(
    readonly pluginId: string,
    private readonly pluginDir: string,
    private readonly manifest: PluginManifest,
    private readonly venvsRoot: string,
    private readonly sdkRoot: string
  ) {}

  /**
   * 功能：启动子进程并完成 initialize 握手，返回插件声明的节点定义。
   * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
   */
  start(): Promise<NodeDefinition[]> {
    if (this.readyPromise) {
      return this.readyPromise;
    }
    this.readyPromise = new Promise<NodeDefinition[]>((resolvePromise, rejectPromise) => {
      const python = pythonFor(this.pluginDir, this.venvsRoot, this.pluginId);
      const env = {
        ...process.env,
        PYTHONPATH: [this.sdkRoot, this.pluginDir, process.env.PYTHONPATH].filter(Boolean).join(":"),
        PYTHONUNBUFFERED: "1",
        PYTHONIOENCODING: "utf-8"
      };
      let child: ChildProcessWithoutNullStreams;
      try {
        child = spawn(python, ["-m", "aivideo_nodes", "--module", this.manifest.python?.module ?? "", "--serve"], { cwd: this.pluginDir, env });
      } catch (error) {
        rejectPromise(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      this.child = child;
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => this.onData(chunk));
      child.stderr.on("data", (chunk: string) => {
        process.stderr.write(`[plugin:${this.pluginId}] ${chunk}`);
      });
      child.on("error", (error) => {
        this.failAll(error);
        rejectPromise(error);
      });
      child.on("exit", (code) => {
        this.child = null;
        this.failAll(new Error(`Python 插件进程退出（code=${code}）`));
        rejectPromise(new Error(`Python 插件进程启动失败（code=${code}）`));
      });
      const timer = setTimeout(() => rejectPromise(new Error(`Python 插件 ${this.pluginId} 启动超时`)), STARTUP_TIMEOUT_MS);
      this.pending.set("initialize", {
        resolve: (value) => {
          clearTimeout(timer);
          const nodes = Array.isArray(value.nodes) ? (value.nodes as NodeDefinition[]) : [];
          this.definitions.splice(0, this.definitions.length, ...nodes);
          resolvePromise(nodes);
        },
        reject: (error) => {
          clearTimeout(timer);
          rejectPromise(error);
        },
        timer: setTimeout(() => undefined, 0)
      });
      this.write({ type: "initialize", id: "initialize", protocolVersion: PROTOCOL_VERSION });
    });
    return this.readyPromise;
  }

  /**
   * 功能：处理 stdin 一行 NDJSON：progress/log 分发到当前请求回调，result/error 结束请求。
   * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
   */
  private onData(chunk: string): void {
    this.buffer += chunk;
    let index = this.buffer.indexOf("\n");
    while (index >= 0) {
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      if (line) {
        this.handleLine(line);
      }
      index = this.buffer.indexOf("\n");
    }
  }

  /**
   * 功能：解析一条桥消息并按类型分发。
   * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
   */
  private handleLine(line: string): void {
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }
    const type = String(message.type ?? "");
    const id = String(message.id ?? "");
    if (type === "initialized") {
      const pending = this.pending.get("initialize");
      this.pending.delete("initialize");
      if (pending) {
        clearTimeout(pending.timer);
        pending.resolve({ nodes: message.nodes });
      }
      return;
    }
    const pending = this.pending.get(id);
    if (!pending) {
      return;
    }
    if (type === "progress") {
      pending.onProgress?.(Number(message.fraction) || 0);
    } else if (type === "log") {
      pending.onLog?.(String(message.message ?? ""));
    } else if (type === "result") {
      clearTimeout(pending.timer);
      this.pending.delete(id);
      pending.resolve((message.outputs ?? {}) as Record<string, unknown>);
    } else if (type === "error") {
      clearTimeout(pending.timer);
      this.pending.delete(id);
      pending.reject(new Error(String(message.message ?? "Python 节点执行失败")));
    }
  }

  /**
   * 功能：向子进程写入一条 NDJSON 消息。
   * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
   */
  private write(message: Record<string, unknown>): void {
    if (!this.child) {
      throw new Error(`Python 插件 ${this.pluginId} 未启动`);
    }
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  /**
   * 功能：让所有在途请求失败（子进程退出时调用）。
   * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
   */
  private failAll(error: Error): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }

  /**
   * 功能：为一个 Python 节点定义生成执行器：物化输入 → execute → 归一化输出（吸 CAS）。
   * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
   */
  executorFor(nodeType: string): NodeExecutor {
    return async ({ inputs, values, context }) => {
      await this.start();
      const id = `req-${this.nextId++}`;
      const prepared = await prepareInputs(context, inputs);
      const env: Record<string, string> = {};
      for (const name of collectEnvNames(process.env)) {
        const value = context.getEnv(name);
        if (value) {
          env[name] = value;
        }
      }
      for (const name of Object.keys(process.env)) {
        const value = context.getEnv(name);
        if (value) {
          env[name] = value;
        }
      }
      const response = await new Promise<Record<string, unknown>>((resolvePromise, rejectPromise) => {
        const timer = setTimeout(() => {
          this.pending.delete(id);
          rejectPromise(new Error(`Python 节点 ${nodeType} 执行超时`));
        }, EXECUTE_TIMEOUT_MS);
        this.pending.set(id, {
          resolve: resolvePromise,
          reject: rejectPromise,
          timer,
          onProgress: (fraction) => context.progress(fraction),
          onLog: (message) => context.log(message)
        });
        const onAbort = (): void => {
          try {
            this.write({ type: "cancel", id });
          } catch {
            // 忽略写入失败
          }
        };
        context.signal.addEventListener("abort", onAbort, { once: true });
        this.write({
          type: "execute",
          id,
          nodeType,
          inputs: prepared,
          values,
          context: { runId: context.runId, nodeId: context.nodeId, workDir: context.workDir, env }
        });
      });
      return normalizeOutputs(context, response);
    };
  }

  /**
   * 功能：关闭子进程（发 shutdown，超时强杀）。
   * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
   */
  async stop(): Promise<void> {
    const child = this.child;
    if (!child) {
      return;
    }
    try {
      this.write({ type: "shutdown", id: "shutdown" });
    } catch {
      // 忽略
    }
    await new Promise<void>((resolvePromise) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        resolvePromise();
      }, 2000);
      child.once("exit", () => {
        clearTimeout(timer);
        resolvePromise();
      });
    });
  }

  /** 当前节点定义。 */
  get nodeDefinitions(): NodeDefinition[] {
    return this.definitions;
  }
}

/**
 * 功能：收集应传给 Python 的环境变量名（所有非内部变量）；作为传给子进程的环境快照。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
function collectEnvNames(source: NodeJS.ProcessEnv): string[] {
  return Object.keys(source).filter((name) => /^[A-Z0-9_]+$/.test(name));
}
