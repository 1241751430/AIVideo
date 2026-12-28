/**
 * @file dsl.ts
 * @author zhangbaohong
 * @date 2026-12-28
 * @description 工作流代码 DSL：wf.add(type, values, inputs) 构造与工作流 JSON 严格 1:1 的节点图，供脚本化生成与代码评审。
 * @see https://github.com/1241751430/AIVideo.git
 */

import type { Workflow, WorkflowEdge, WorkflowNode } from "@aivideo/graph";

/** 节点句柄：out(port) 生成到下游端口的连线引用。 */
export interface NodeHandle {
  readonly id: string;
  readonly type: string;
  out(port: string): PortRef;
}

/** 端口引用：记录来源节点与端口。 */
export interface PortRef {
  readonly nodeId: string;
  readonly port: string;
}

/** 工作流构建器：add 节点、connect 连线、返回 JSON。 */
export class WorkflowBuilder {
  private readonly nodes: WorkflowNode[] = [];
  private readonly edges: WorkflowEdge[] = [];
  private readonly groups: Array<{ id: string; title: string; nodeIds: string[] }> = [];
  private counter = 0;

  constructor(
    readonly name: string,
    readonly id?: string
  ) {}

  /**
   * 功能：添加一个节点；inputs 传入 PortRef 即自动建立一条连线，值为字面量则写入 values。
   * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
   */
  add(
    type: string,
    values: Record<string, unknown> = {},
    inputs: Record<string, PortRef> = {}
  ): NodeHandle {
    this.counter += 1;
    const id = `n${this.counter}`;
    const node: WorkflowNode = { id, type, values, position: { x: 0, y: 0 } };
    this.nodes.push(node);
    const handle: NodeHandle = {
      id,
      type,
      out: (port) => ({ nodeId: id, port })
    };
    for (const [port, ref] of Object.entries(inputs)) {
      this.connect(ref, handle, port);
    }
    return handle;
  }

  /**
   * 功能：连接两个端口：from.out → to.port。
   * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
   */
  connect(from: PortRef, to: NodeHandle, port: string): void {
    this.edges.push({
      id: `e${this.edges.length + 1}`,
      from: { node: from.nodeId, port: from.port },
      to: { node: to.id, port }
    });
  }

  /**
   * 功能：给画布打分组（仅编辑器显示）。
   * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
   */
  group(title: string, handles: NodeHandle[]): void {
    this.groups.push({ id: `g${this.groups.length + 1}`, title, nodeIds: handles.map((h) => h.id) });
  }

  /**
   * 功能：产出与 JSON 严格 1:1 的工作流对象（顺序即添加顺序）。
   * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
   */
  toJSON(): Workflow {
    return {
      schemaVersion: 1,
      id: this.id ?? this.name,
      name: this.name,
      nodes: this.nodes,
      edges: this.edges,
      ...(this.groups.length > 0 ? { groups: this.groups } : {})
    };
  }
}

/**
 * 功能：DSL 入口：workflow("名称", (w) => { ... return outputs })，回调可返回任意句柄或对象，返回值仅作语义标注。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
export function workflow<T>(name: string, build: (w: WorkflowBuilder) => T, id?: string): Workflow & { _result?: T } {
  const builder = new WorkflowBuilder(name, id);
  const result = build(builder);
  const json = builder.toJSON();
  return Object.defineProperty(json, "_result", { value: result, enumerable: false }) as Workflow & { _result?: T };
}

/**
 * 功能：把 PortRef 或 NodeHandle.out 的结果转回规范引用（直接接受 {nodeId, port}）。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
export function ref(src: { node: string | { id: string }; port: string }): PortRef {
  return { nodeId: typeof src.node === "string" ? src.node : src.node.id, port: src.port };
}
