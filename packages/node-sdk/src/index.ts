/**
 * @file index.ts
 * @author zhangbaohong
 * @date 2026-12-28
 * @description 节点 SDK：defineNode / definePlugin 定义辅助、单节点运行器，供内置节点与第三方 TS 插件共用。
 * @see https://github.com/1241751430/AIVideo.git
 */

import type { NodeContext, NodeDefinition, NodeExecutor, NodeInputValues, NodeOutputValues, PortSpec } from "@aivideo/graph";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** 带执行器的节点定义包。 */
export interface NodeModule {
  definition: NodeDefinition;
  execute: NodeExecutor;
}

export interface DefineNodeInput {
  type: string;
  title: string;
  category: string;
  version?: string;
  description?: string;
  inputs?: PortSpec[];
  outputs?: PortSpec[];
  flags?: NodeDefinition["flags"];
  execute: NodeExecutor;
}

/**
 * 功能：定义节点的简写：补默认 version 与端口数组，返回带执行器的 NodeModule。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
export function defineNode(input: DefineNodeInput): NodeModule {
  const definition: NodeDefinition = {
    type: input.type,
    title: input.title,
    category: input.category,
    version: input.version ?? "1.0.0",
    ...(input.description ? { description: input.description } : {}),
    inputs: input.inputs ?? [],
    outputs: input.outputs ?? [],
    ...(input.flags ? { flags: input.flags } : {})
  };
  return { definition, execute: input.execute };
}

/** 插件注册接口：插件 register(api) 时可用的注册方法。 */
export interface PluginApi {
  registerNode(module: NodeModule): void;
  registerProvider(spec: ProviderSpec): void;
  readonly version: string;
}

/** 插件声明的模型提供者注册项（交由宿主装配进运行时）。 */
export interface ProviderSpec {
  type: string;
  capability: "text" | "image" | "video" | "speech" | "music" | "vision";
  /** 插件包内导出工厂函模块的相对路径；工厂签名 (id, config) => Provider。 */
  entry?: string;
}

/** 插件模块的返回形状。 */
export interface PluginExport {
  nodes?: NodeModule[];
  providers?: ProviderSpec[];
  register?: (api: PluginApi) => void | Promise<void>;
}

/**
 * 功能：定义插件：把节点模块、Provider 声明或 register 函数整理成标准 PluginExport。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
export function definePlugin(input: PluginExport): PluginExport {
  return input;
}

/** 单节点运行参数：字面值 + 模拟输入。 */
export interface RunNodeInput {
  values?: Record<string, unknown>;
  inputs?: NodeInputValues;
  cwd?: string;
}

/**
 * 功能：单节点运行器：在临时工作目录里直接跑一个节点执行器（插件作者离线调试用，不起服务）。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
export async function runNode(
  module: Pick<NodeModule, "execute">,
  input: RunNodeInput = {}
): Promise<NodeOutputValues> {
  const workDir = mkdtempSync(join(input.cwd ?? tmpdir(), "aivideo-node-"));
  const controller = new AbortController();
  const context: NodeContext = {
    runId: "local",
    nodeId: "local",
    workDir,
    signal: controller.signal,
    log: (message) => console.log(message),
    progress: () => undefined,
    getEnv: (name) => process.env[name]
  };
  try {
    const slots: NodeInputValues = {};
    const values = input.values ?? {};
    return await module.execute({ inputs: { ...values, ...(input.inputs ?? {}) }, values, context });
  } finally {
    if (!input.cwd) {
      rmSync(workDir, { recursive: true, force: true });
    }
  }
}
