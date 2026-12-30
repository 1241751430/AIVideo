/**
 * @file api.ts
 * @author zhangbaohong
 * @date 2026-12-28
 * @description 前端 API 客户端：节点、工作流、运行（含 SSE 事件流）、产物、上传、插件、提供者、设置、成本。
 * @see https://github.com/1241751430/AIVideo.git
 */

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

export interface NodeDefinition {
  type: string;
  title: string;
  category: string;
  version: string;
  description?: string;
  inputs: PortSpec[];
  outputs: PortSpec[];
  flags?: { remote?: boolean; cache?: boolean; review?: boolean; isOutput?: boolean };
}

export interface WorkflowNode {
  id: string;
  type: string;
  values?: Record<string, unknown>;
  position?: { x: number; y: number };
  disabled?: boolean;
}

export interface WorkflowEdge {
  id: string;
  from: { node: string; port: string };
  to: { node: string; port: string };
}

export interface Workflow {
  schemaVersion: number;
  id: string;
  name: string;
  description?: string;
  nodes: WorkflowNode[];
  edges: WorkflowEdge[];
  groups?: Array<{ id: string; title: string; nodeIds: string[] }>;
  builtin?: boolean;
}

export interface WorkflowListItem {
  id: string;
  name: string;
  description?: string;
  builtin: boolean;
  pluginId?: string;
  nodeCount: number;
  updatedAt: string;
}

export interface ArtifactRef {
  id: string;
  mime: string;
  size: number;
  kind?: string;
  name?: string;
  meta?: Record<string, unknown>;
  provenance?: Record<string, unknown>;
}

export interface Diagnostic {
  severity: "error" | "warning";
  code: string;
  message: string;
  nodeId?: string;
  edgeId?: string;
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

export interface NodeExecution {
  nodeId: string;
  nodeType: string;
  status: string;
  cacheKey: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  error: string | null;
  costUsd: number;
  output: Record<string, unknown> | null;
}

export interface RunDetail {
  id: string;
  workflowId: string | null;
  workflow: Workflow;
  profile: string | null;
  status: string;
  createdAt: string;
  finishedAt: string | null;
  error: string | null;
  costUsd: number;
  costs: Array<Record<string, unknown>>;
  executions: NodeExecution[];
  queuePosition?: number;
  pendingReviewNode?: string | null;
}

export interface PluginInfo {
  manifest: { id: string; name: string; version: string; description?: string };
  dir: string;
  kind: "local" | "npm";
  enabled: boolean;
  status: string;
  error?: string;
  nodes: NodeDefinition[];
}

export interface ProviderInfo {
  id: string;
  type: string;
  capability: string;
  vendor?: string;
  enabled: boolean;
  model?: string;
  modelEnv?: string;
  apiKeyEnv?: string;
  keyConfigured?: boolean;
  pricing?: { unit: string; perUnitUsd?: number };
  description?: string;
}

export interface ProvidersResponse {
  activeEnv: string;
  defaults: Record<string, unknown>;
  profiles: Record<string, Record<string, string>>;
  providers: ProviderInfo[];
  active: Record<string, { id: string; remote: boolean } | null>;
}

export interface RunEvent {
  seq?: number;
  at?: string;
  type: string;
  runId?: string;
  nodeId?: string;
  nodeType?: string;
  fraction?: number;
  message?: string;
  cached?: boolean;
  output?: Record<string, unknown>;
  error?: string;
  reason?: string;
  title?: string;
  outputs?: Record<string, Record<string, unknown>>;
}

// ---------- 对话编排 ----------

export interface ChatSession {
  id: string;
  title: string;
  workflow_id: string | null;
  created_at: string;
  messageCount?: number;
}

export interface ChatMessage {
  id: string;
  session_id: string;
  role: string;
  content: string;
  workflow_json: string | null;
  diagnostics_json: string | null;
  proposal_json: string | null;
  /** 1 = 提案已被放行落库，不能再操作。 */
  accepted?: number;
  created_at: string;
}

/** 提案卡片的复用预估（服务端 diffWorkflows 产出）。 */
export interface ChatProposal {
  action: "create" | "patch";
  estimate: {
    total: number;
    unchanged: number;
    rerun: number;
    rerunRemote: Array<{ nodeId: string; type: string; title: string }>;
  };
}

export interface ChatTurnResponse {
  sessionId: string;
  messageId: string;
  role: "assistant" | "error";
  reply: string;
  action?: "create" | "patch" | "clarify";
  question?: string;
  workflow?: Workflow;
  proposal?: ChatProposal["estimate"];
  diagnostics?: Diagnostic[];
}

/**
 * 功能：通用 JSON 请求封装：非 2xx 抛出带服务端 message 的错误。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    ...init,
    headers: { ...(init?.body ? { "content-type": "application/json" } : {}), ...(init?.headers ?? {}) }
  });
  const text = await response.text();
  let payload: unknown = null;
  try {
    payload = text ? JSON.parse(text) : null;
  } catch {
    payload = null;
  }
  if (!response.ok) {
    const errorMessage =
      payload && typeof payload === "object" && typeof (payload as { error?: string }).error === "string"
        ? (payload as { error: string }).error
        : `HTTP ${response.status}`;
    throw new Error(errorMessage);
  }
  return payload as T;
}

export const api = {
  healthz: () => request<{ ok: boolean; version: string; nodes: number; plugins: number; activeRuns: number; queuedRuns: number }>("/api/healthz"),
  nodes: () => request<{ nodes: NodeDefinition[]; categories: string[] }>("/api/nodes"),
  workflows: () => request<{ workflows: WorkflowListItem[] }>("/api/workflows"),
  workflow: (id: string) => request<Workflow>(`/api/workflows/${encodeURIComponent(id)}`),
  saveWorkflow: (workflow: Workflow) =>
    workflow.id && !workflow.builtin && !workflow.id.startsWith("builtin.")
      ? request<{ workflow: Workflow }>(`/api/workflows/${encodeURIComponent(workflow.id)}`, { method: "PUT", body: JSON.stringify(workflow) })
      : request<{ workflow: Workflow }>("/api/workflows", { method: "POST", body: JSON.stringify({ ...workflow, id: undefined }) }),
  saveWorkflowAsNew: (workflow: Workflow) =>
    request<{ workflow: Workflow }>("/api/workflows", { method: "POST", body: JSON.stringify({ ...workflow, id: `user.${Date.now().toString(36)}` }) }),
  deleteWorkflow: (id: string) => request<{ ok: boolean }>(`/api/workflows/${encodeURIComponent(id)}`, { method: "DELETE" }),
  validateWorkflow: (workflow: Workflow) =>
    request<{ ok: boolean; diagnostics: Diagnostic[] }>("/api/workflows/validate", { method: "POST", body: JSON.stringify(workflow) }),
  exportWorkflowUrl: (id: string) => `/api/workflows/${encodeURIComponent(id)}/export`,
  importWorkflow: (workflow: unknown) => request<{ workflow: Workflow; workflows: WorkflowListItem[] }>("/api/workflows/import", { method: "POST", body: JSON.stringify(workflow) }),
  runs: (limit = 100) => request<{ runs: RunListItem[] }>(`/api/runs?limit=${limit}`),
  run: (id: string) => request<RunDetail>(`/api/runs/${encodeURIComponent(id)}`),
  createRun: (body: { workflow?: Workflow; workflowId?: string; inputs?: Record<string, Record<string, unknown>>; profile?: string; targetNodeIds?: string[]; guided?: boolean }) =>
    request<{ run: { id: string; status: string } }>("/api/runs", { method: "POST", body: JSON.stringify(body) }),
  cancelRun: (id: string) => request<{ ok: boolean }>(`/api/runs/${encodeURIComponent(id)}/cancel`, { method: "POST" }),
  confirmRun: (id: string, approved: boolean) =>
    request<{ ok: boolean }>(`/api/runs/${encodeURIComponent(id)}/confirm`, { method: "POST", body: JSON.stringify({ approved }) }),
  retryRun: (id: string) => request<{ ok: boolean }>(`/api/runs/${encodeURIComponent(id)}/retry`, { method: "POST" }),
  deleteRun: (id: string) => request<{ ok: boolean }>(`/api/runs/${encodeURIComponent(id)}`, { method: "DELETE" }),
  plugins: () => request<{ plugins: PluginInfo[] }>("/api/plugins"),
  installPlugin: (source: string) => request<{ ok: boolean; plugins: PluginInfo[] }>("/api/plugins/install", { method: "POST", body: JSON.stringify({ source }) }),
  togglePlugin: (id: string, enabled: boolean) =>
    request<{ ok: boolean; plugins: PluginInfo[] }>(`/api/plugins/${encodeURIComponent(id)}/toggle`, { method: "POST", body: JSON.stringify({ enabled }) }),
  reloadPlugin: (id: string) =>
    request<{ ok: boolean; plugins: PluginInfo[] }>(`/api/plugins/${encodeURIComponent(id)}/reload`, { method: "POST" }),
  removePlugin: (id: string) => request<{ ok: boolean }>(`/api/plugins/${encodeURIComponent(id)}`, { method: "DELETE" }),
  providers: () => request<ProvidersResponse>("/api/providers"),
  testProviders: (profile?: string, live = false) =>
    request<{ results: Array<{ providerId: string; capability: string; ok: boolean; message: string }> }>("/api/providers/test", {
      method: "POST",
      body: JSON.stringify({ profile, live })
    }),
  setSecret: (key: string, value: string) => request<{ ok: boolean }>("/api/providers/secrets", { method: "POST", body: JSON.stringify({ key, value }) }),
  settings: () => request<{ settings: Record<string, string> }>("/api/settings"),
  saveSettings: (patch: Record<string, unknown>) => request<{ settings: Record<string, string> }>("/api/settings", { method: "PUT", body: JSON.stringify(patch) }),
  costs: () =>
    request<{ totalUsd: number; byProvider: Array<Record<string, unknown>>; recent: Array<Record<string, unknown>> }>("/api/costs"),
  artifactUrl: (id: string) => `/api/artifacts/${encodeURIComponent(id)}/content`,
  // ---------- 对话编排 ----------
  chatSessions: () => request<{ sessions: ChatSession[] }>("/api/chat/sessions"),
  chatSession: (id: string) => request<{ session: ChatSession; messages: ChatMessage[] }>(`/api/chat/sessions/${encodeURIComponent(id)}`),
  createChatSession: (workflowId?: string) =>
    request<{ session: ChatSession }>("/api/chat/sessions", { method: "POST", body: JSON.stringify(workflowId ? { workflowId } : {}) }),
  chatSend: (id: string, text: string) =>
    request<ChatTurnResponse>(`/api/chat/sessions/${encodeURIComponent(id)}/messages`, { method: "POST", body: JSON.stringify({ text }) }),
  acceptChatProposal: (id: string, run: boolean) =>
    request<{ workflowId: string; runId?: string }>(`/api/chat/sessions/${encodeURIComponent(id)}/accept`, { method: "POST", body: JSON.stringify({ run }) }),
  deleteChatSession: (id: string) => request<{ ok: boolean }>(`/api/chat/sessions/${encodeURIComponent(id)}`, { method: "DELETE" }),
  upload: async (file: File): Promise<ArtifactRef> => {
    const response = await fetch("/api/uploads", {
      method: "POST",
      headers: { "content-type": file.type || "application/octet-stream", "x-filename": encodeURIComponent(file.name) },
      body: file
    });
    const payload = (await response.json()) as { artifact?: ArtifactRef; error?: string };
    if (!response.ok || !payload.artifact) {
      throw new Error(payload.error ?? `上传失败 HTTP ${response.status}`);
    }
    return payload.artifact;
  }
};

/**
 * 功能：订阅一个 run 的 SSE 事件流（EventSource，自动带 Last-Event-ID），返回关闭函数。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
export function subscribeRunEvents(runId: string, onEvent: (event: RunEvent) => void, lastEventId = 0): () => void {
  const url = `/api/runs/${encodeURIComponent(runId)}/events${lastEventId > 0 ? `?lastEventId=${lastEventId}` : ""}`;
  const source = new EventSource(url, { withCredentials: false });
  const handler = (raw: MessageEvent): void => {
    try {
      onEvent(JSON.parse(raw.data) as RunEvent);
    } catch {
      // 忽略坏消息
    }
  };
  for (const type of [
    "run.started",
    "run.finished",
    "run.failed",
    "run.cancelled",
    "node.started",
    "node.progress",
    "node.log",
    "node.review",
    "node.finished",
    "node.failed",
    "node.skipped"
  ]) {
    source.addEventListener(type, handler as EventListener);
  }
  source.onerror = () => {
    // 让浏览器自动重连；终态后服务端会结束流，这里无需特殊处理。
  };
  return () => source.close();
}
