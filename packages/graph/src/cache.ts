/**
 * @file cache.ts
 * @author zhangbaohong
 * @date 2026-12-28
 * @description 图内核的规范化序列化与缓存键计算：结构化值按稳定 JSON 求指纹，媒体产物按内容寻址 id 求指纹。
 * @see https://github.com/1241751430/AIVideo.git
 */

import { createHash } from "node:crypto";
import type { ArtifactRef, Workflow, WorkflowEdge, WorkflowNode } from "./types.js";

/**
 * 功能：把任意值序列化为与键序无关的稳定 JSON（对象键排序、数组保序、跳过 undefined）。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "undefined";
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(",")}}`;
}

/**
 * 功能：计算任意字符串的 sha256（小写十六进制）。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
export function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/**
 * 功能：判断一个值是否像媒体产物引用（带 id 与 mime 的 artifact 视图）。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
export function isArtifactRef(value: unknown): value is ArtifactRef {
  return Boolean(value) && typeof value === "object" && typeof (value as ArtifactRef).id === "string" && typeof (value as ArtifactRef).mime === "string";
}

/**
 * 功能：提取一组节点输入值的指纹：媒体产物按内容 sha256，数组逐项，结构化值按稳定 JSON。
 * 对象里值为 undefined 的键直接跳过：产物写库前会经 JSON.stringify（丢 undefined 键），
 * 若这里把 undefined 记成 null，下一次同输入的指纹就会多出一个键，缓存永远打不中。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
export function fingerprintValue(value: unknown): unknown {
  if (isArtifactRef(value)) {
    return { $artifact: value.id };
  }
  if (value === undefined) {
    return null;
  }
  if (Array.isArray(value)) {
    return value.map((item) => fingerprintValue(item));
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === undefined) {
        continue;
      }
      out[k] = fingerprintValue(v);
    }
    return out;
  }
  return value;
}

export interface CacheKeyInput {
  nodeType: string;
  version: string;
  values: Record<string, unknown>;
  inputs: Record<string, unknown>;
  /** 节点可能依赖的外部配置（如生效 profile 的 provider id / 模型），参与缓存键以免换模型后复用旧产物。 */
  environment?: string;
}

/**
 * 功能：计算节点执行的缓存键：类型@版本 + 字面值 + 输入指纹 + 外部环境标识。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
export function cacheKeyFor(input: CacheKeyInput): string {
  return sha256(
    stableStringify({
      type: input.nodeType,
      version: input.version,
      values: input.values,
      inputs: fingerprintValue(input.inputs),
      env: input.environment ?? ""
    })
  );
}

/**
 * 功能：把工作流归一化为执行视图：补全 schemaVersion / 节点 / 连线默认值，保留未知字段。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
export function normalizeWorkflow(raw: Partial<Workflow> & { nodes?: WorkflowNode[]; edges?: WorkflowEdge[] }): Workflow {
  return {
    schemaVersion: raw.schemaVersion ?? 1,
    id: raw.id ?? "workflow",
    name: raw.name ?? "未命名工作流",
    ...(raw.description ? { description: raw.description } : {}),
    nodes: Array.isArray(raw.nodes) ? raw.nodes : [],
    edges: Array.isArray(raw.edges) ? raw.edges : [],
    ...(raw.groups ? { groups: raw.groups } : {})
  };
}
