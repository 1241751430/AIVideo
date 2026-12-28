/**
 * @file validate.ts
 * @author zhangbaohong
 * @date 2026-12-28
 * @description 工作流校验：节点类型存在性、端口与类型兼容、必填输入、字面值约束与环路检测，输出结构化诊断。
 * @see https://github.com/1241751430/AIVideo.git
 */

import { ALL_PORT_TYPES, type Diagnostic, type NodeDefinition, type PortType, type WidgetSpec, type Workflow } from "./types.js";

/**
 * 功能：获取节点定义上的输入端口；找不到时返回 undefined。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
function findInput(def: NodeDefinition, port: string) {
  return def.inputs.find((item) => item.name === port);
}

/**
 * 功能：获取节点定义上的输出端口；找不到时返回 undefined。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
function findOutput(def: NodeDefinition, port: string) {
  return def.outputs.find((item) => item.name === port);
}

/**
 * 功能：判断两个端口类型能否相连：相等、任一端为 any，或同为媒体类型之外的同名类型。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
export function isPortCompatible(fromType: PortType, toType: PortType): boolean {
  if (fromType === toType || fromType === "any" || toType === "any") {
    return true;
  }
  return false;
}

/**
 * 功能：校验一组字面值是否满足控件约束：number 范围、select 选项、required 文本非空。返回问题描述或 null。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
export function validateWidgetValue(value: unknown, widget: WidgetSpec | undefined): string | null {
  if (!widget || value === undefined) {
    return null;
  }
  if (widget.kind === "number" || widget.kind === "slider") {
    const parsed = typeof value === "number" ? value : Number(value);
    if (!Number.isFinite(parsed)) {
      return "必须是数字";
    }
    if (typeof widget.min === "number" && parsed < widget.min) {
      return `不能小于 ${widget.min}`;
    }
    if (typeof widget.max === "number" && parsed > widget.max) {
      return `不能大于 ${widget.max}`;
    }
    return null;
  }
  if (widget.kind === "select") {
    if (widget.options && widget.options.length > 0 && !widget.options.includes(String(value))) {
      return `必须是以下选项之一：${widget.options.join(" / ")}`;
    }
    return null;
  }
  if (widget.kind === "boolean") {
    return typeof value === "boolean" ? null : "必须是布尔值";
  }
  return null;
}

/**
 * 功能：计算图中从目标节点可达的祖先闭包（含目标自身），供部分执行与环路检测使用。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
export function ancestorClosure(workflow: Workflow, targets: string[]): Set<string> {
  const incoming = new Map<string, string[]>();
  for (const edge of workflow.edges) {
    const list = incoming.get(edge.to.node) ?? [];
    list.push(edge.from.node);
    incoming.set(edge.to.node, list);
  }
  const seen = new Set<string>();
  const stack = [...targets];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (seen.has(current)) {
      continue;
    }
    seen.add(current);
    for (const parent of incoming.get(current) ?? []) {
      if (!seen.has(parent)) {
        stack.push(parent);
      }
    }
  }
  return seen;
}

/**
 * 功能：检测有向环并返回组一环的节点序列（无环返回 null）。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
export function findCycle(workflow: Workflow): string[] | null {
  const adjacency = new Map<string, string[]>();
  for (const node of workflow.nodes) {
    adjacency.set(node.id, []);
  }
  for (const edge of workflow.edges) {
    if (adjacency.has(edge.from.node) && adjacency.has(edge.to.node)) {
      adjacency.get(edge.from.node)!.push(edge.to.node);
    }
  }
  const state = new Map<string, "visiting" | "done">();
  const stack: string[] = [];
  const visit = (id: string): string[] | null => {
    state.set(id, "visiting");
    stack.push(id);
    for (const next of adjacency.get(id) ?? []) {
      const s = state.get(next);
      if (s === "visiting") {
        const start = stack.indexOf(next);
        return [...stack.slice(start), next];
      }
      if (!s) {
        const found = visit(next);
        if (found) {
          return found;
        }
      }
    }
    stack.pop();
    state.set(id, "done");
    return null;
  };
  for (const node of workflow.nodes) {
    if (!state.has(node.id)) {
      const found = visit(node.id);
      if (found) {
        return found;
      }
    }
  }
  return null;
}

/**
 * 功能：拓扑排序节点顺序（Kahn 算法，稳定按工作流声明顺序）。存在环时返回已排出的前缀。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
export function topologicalOrder(workflow: Workflow): string[] {
  const indegree = new Map<string, number>();
  const adjacency = new Map<string, string[]>();
  for (const node of workflow.nodes) {
    indegree.set(node.id, 0);
    adjacency.set(node.id, []);
  }
  for (const edge of workflow.edges) {
    if (!indegree.has(edge.to.node) || !indegree.has(edge.from.node)) {
      continue;
    }
    indegree.set(edge.to.node, (indegree.get(edge.to.node) ?? 0) + 1);
    adjacency.get(edge.from.node)!.push(edge.to.node);
  }
  const order = workflow.nodes.map((node) => node.id).filter((id) => (indegree.get(id) ?? 0) === 0);
  const result: string[] = [];
  while (order.length > 0) {
    const current = order.shift()!;
    result.push(current);
    for (const next of adjacency.get(current) ?? []) {
      const remaining = (indegree.get(next) ?? 0) - 1;
      indegree.set(next, remaining);
      if (remaining === 0) {
        order.push(next);
      }
    }
  }
  return result;
}

/**
 * 功能：校验整个工作流，返回全部错误与警告诊断；节点类型缺失只报 warning（编辑器可占位显示）。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
export function validateWorkflow(workflow: Workflow, definitions: Map<string, NodeDefinition>): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  const nodeById = new Map(workflow.nodes.map((node) => [node.id, node]));
  if (nodeById.size !== workflow.nodes.length) {
    diagnostics.push({ severity: "error", code: "duplicate-node-id", message: "工作流中存在重复的节点 id" });
  }

  for (const node of workflow.nodes) {
    const def = definitions.get(node.type);
    if (!def) {
      diagnostics.push({ severity: "warning", code: "unknown-node", message: `未找到节点类型 ${node.type}（缺少插件？）`, nodeId: node.id });
      continue;
    }
    const values = node.values ?? {};
    const incoming = new Set(workflow.edges.filter((edge) => edge.to.node === node.id).map((edge) => edge.to.port));
    for (const input of def.inputs) {
      const hasValue = values[input.name] !== undefined;
      const connected = incoming.has(input.name);
      if (input.required && !hasValue && !connected) {
        diagnostics.push({ severity: "error", code: "missing-input", message: `节点「${def.title}」的必填输入 ${input.name} 未连接且未赋值`, nodeId: node.id });
      }
      const valueProblem = validateWidgetValue(values[input.name], input.widget);
      if (valueProblem) {
        diagnostics.push({ severity: "error", code: "invalid-value", message: `节点「${def.title}」的参数 ${input.name} 不合法：${valueProblem}`, nodeId: node.id });
      }
      if (!ALL_PORT_TYPES.includes(input.type)) {
        diagnostics.push({ severity: "warning", code: "unknown-port-type", message: `节点「${def.title}」使用了未知端口类型 ${String(input.type)}`, nodeId: node.id });
      }
    }
  }

  for (const edge of workflow.edges) {
    const from = nodeById.get(edge.from.node);
    const to = nodeById.get(edge.to.node);
    if (!from || !to) {
      diagnostics.push({ severity: "error", code: "dangling-edge", message: `连线 ${edge.id} 指向不存在的节点`, edgeId: edge.id });
      continue;
    }
    const fromDef = definitions.get(from.type);
    const toDef = definitions.get(to.type);
    if (!fromDef || !toDef) {
      continue;
    }
    const fromPort = findOutput(fromDef, edge.from.port);
    const toPort = findInput(toDef, edge.to.port);
    if (!fromPort) {
      diagnostics.push({ severity: "error", code: "missing-output-port", message: `节点「${fromDef.title}」没有输出端口 ${edge.from.port}`, edgeId: edge.id });
      continue;
    }
    if (!toPort) {
      diagnostics.push({ severity: "error", code: "missing-input-port", message: `节点「${toDef.title}」没有输入端口 ${edge.to.port}`, edgeId: edge.id });
      continue;
    }
    if (!isPortCompatible(fromPort.type, toPort.type)) {
      diagnostics.push({
        severity: "error",
        code: "type-mismatch",
        message: `连线 ${edge.id} 类型不匹配：${fromDef.title}.${fromPort.name}（${fromPort.type}）→ ${toDef.title}.${toPort.name}（${toPort.type}）`,
        edgeId: edge.id
      });
    }
  }

  const cycle = findCycle(workflow);
  if (cycle) {
    diagnostics.push({ severity: "error", code: "cycle", message: `工作流存在环路：${cycle.join(" → ")}` });
  }
  return diagnostics;
}
