/**
 * @file types.ts
 * @author zhangbaohong
 * @date 2026-12-28
 * @description 图内核类型定义：端口类型、节点定义、工作流 JSON、校验诊断与执行事件。
 * @see https://github.com/1241751430/AIVideo.git
 */

/** 端口类型：基础值、媒体、领域对象。 */
export type PortType =
  | "text"
  | "number"
  | "boolean"
  | "json"
  | "any"
  | "image"
  | "video"
  | "audio"
  | "brief"
  | "script"
  | "storyboard"
  | "shot"
  | "shot[]"
  | "captions"
  | "manifest"
  | "skill"
  | "license"
  | "deliverable";

/** 媒体端口集合：任一媒体类型都可以接 `any`，彼此不可互接。 */
export const MEDIA_PORT_TYPES: readonly PortType[] = ["image", "video", "audio"];
export const ALL_PORT_TYPES: readonly PortType[] = [
  "text",
  "number",
  "boolean",
  "json",
  "any",
  "image",
  "video",
  "audio",
  "brief",
  "script",
  "storyboard",
  "shot",
  "shot[]",
  "captions",
  "manifest",
  "skill",
  "license",
  "deliverable"
];

/** 前端参数控件描述：决定节点检查器怎么渲染这个输入端。 */
export interface WidgetSpec {
  kind: "text" | "textarea" | "number" | "slider" | "select" | "boolean" | "json" | "secret";
  options?: string[];
  min?: number;
  max?: number;
  step?: number;
  placeholder?: string;
}

export interface PortSpec {
  name: string;
  type: PortType;
  required?: boolean;
  default?: unknown;
  widget?: WidgetSpec;
  description?: string;
}

export interface NodeFlags {
  /** 远端付费调用：受预算闸门约束并记账。 */
  remote?: boolean;
  /** 显式 `false` 时禁止缓存（随机取样类节点）。 */
  cache?: boolean;
  /** 执行前暂停等待人工确认。 */
  review?: boolean;
  /** 默认执行目标。 */
  isOutput?: boolean;
}

/** 节点定义：插件与内置节点共用同一契约。 */
export interface NodeDefinition {
  type: string;
  title: string;
  category: string;
  version: string;
  description?: string;
  inputs: PortSpec[];
  outputs: PortSpec[];
  flags?: NodeFlags;
}

/** 媒体产物的内容寻址引用：CAS 里一条 artifact 记录的最小视图。 */
export interface ArtifactRef {
  /** artifact id（即 sha256）。 */
  id: string;
  mime: string;
  size: number;
  name?: string;
  kind?: "image" | "video" | "audio" | "text" | "json" | "file";
  meta?: Record<string, unknown>;
  provenance?: Record<string, unknown>;
}

/** 节点执行的输入值：连线值或字面值。 */
export type NodeInputValues = Record<string, unknown>;
export type NodeOutputValues = Record<string, unknown>;

/** 产物存储接口：宿主（服务端/CLI）实现，节点通过上下文读写内容寻址产物。 */
export interface ArtifactStore {
  /** 把本地文件吸入 CAS 并登记元数据，返回引用。 */
  putFile(path: string, meta?: Partial<ArtifactRef>): Promise<ArtifactRef>;
  /** 把字节吸入 CAS，返回引用。 */
  putBuffer(buffer: Buffer, meta?: Partial<ArtifactRef>): Promise<ArtifactRef>;
  /** 把 JSON 值存为产物（mime application/json）。 */
  putJson(value: unknown, meta?: Partial<ArtifactRef>): Promise<ArtifactRef>;
  /** 把产物内容物化到目标目录，返回本地绝对路径。 */
  materialize(ref: ArtifactRef, destDir: string, filename?: string): Promise<string>;
  /** 读取 JSON 类产物的内容。 */
  readJson<T = unknown>(ref: ArtifactRef): Promise<T>;
  /** 读取原始字节。 */
  readBuffer(ref: ArtifactRef): Promise<Buffer>;
}

/** 一次远端调用的用量记录：供成本账本记账。 */
export interface UsageRecord {
  provider: string;
  model?: string;
  unit: "token" | "image" | "second" | "audio-second" | "call";
  amount: number;
  usd?: number;
}

export interface NodeContext {
  runId: string;
  nodeId: string;
  /** 本次运行使用的 provider profile（缺省为自动推断/默认档）。 */
  profile?: string;
  /** 本节点独占的临时工作目录（绝对路径）。 */
  workDir: string;
  signal: AbortSignal;
  log: (message: string) => void;
  progress: (fraction: number) => void;
  /** 上报远端调用用量（成本账本）。 */
  reportUsage?: (usage: UsageRecord) => void;
  /** 产物存储（内容寻址）。 */
  artifacts?: ArtifactStore;
  /** 解析环境变量（来自 .env / data/secrets.env / 配置）。 */
  getEnv: (name: string) => string | undefined;
}

/** 节点执行器：返回值按 outputs 端口名索引。 */
export interface NodeExecutor {
  (input: {
    inputs: NodeInputValues;
    values: Record<string, unknown>;
    context: NodeContext;
  }): Promise<NodeOutputValues>;
}

export interface WorkflowNode {
  id: string;
  type: string;
  values?: Record<string, unknown>;
  position?: { x: number; y: number };
  /** 画布折叠/禁用：禁用节点不执行，其输出视为未定义。 */
  disabled?: boolean;
  /** 运行前等待人工确认（分步确认模式）；节点定义里的 flags.review 也可强制开启。 */
  review?: boolean;
}

export interface WorkflowEdge {
  id: string;
  from: { node: string; port: string };
  to: { node: string; port: string };
}

export interface WorkflowGroup {
  id: string;
  title: string;
  nodeIds: string[];
}

export interface Workflow {
  schemaVersion: number;
  id: string;
  name: string;
  description?: string;
  nodes: WorkflowNode[];
  edges: WorkflowEdge[];
  groups?: WorkflowGroup[];
}

export interface Diagnostic {
  severity: "error" | "warning";
  code: string;
  message: string;
  nodeId?: string;
  edgeId?: string;
}

export type RunStatus = "queued" | "running" | "done" | "failed" | "cancelled";
export type NodeExecutionStatus = "pending" | "running" | "done" | "failed" | "skipped" | "cached";

/** 执行事件：写库并走 SSE。 */
export type RunEvent =
  | { type: "run.started"; runId: string }
  | { type: "node.started"; runId: string; nodeId: string; nodeType: string }
  | { type: "node.progress"; runId: string; nodeId: string; fraction: number }
  | { type: "node.log"; runId: string; nodeId: string; message: string }
  | { type: "node.finished"; runId: string; nodeId: string; cached: boolean; output: NodeOutputValues }
  | { type: "node.failed"; runId: string; nodeId: string; error: string }
  | { type: "node.skipped"; runId: string; nodeId: string; reason: string }
  | { type: "node.review"; runId: string; nodeId: string; nodeType: string; title: string }
  | { type: "run.finished"; runId: string; outputs: Record<string, NodeOutputValues> }
  | { type: "run.failed"; runId: string; error: string }
  | { type: "run.cancelled"; runId: string };
