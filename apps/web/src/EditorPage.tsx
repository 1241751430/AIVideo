/**
 * @file EditorPage.tsx
 * @author zhangbaohong
 * @date 2026-12-28
 * @description 画布编辑器：React Flow 节点画布 + 左侧节点面板 + 右侧检查器 + 底部运行面板；含快捷出片表单、校验诊断、保存/另存为/导入导出与实时执行状态。
 * @see https://github.com/1241751430/AIVideo.git
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Background,
  BackgroundVariant,
  Controls,
  MarkerType,
  MiniMap,
  ReactFlow,
  ReactFlowProvider,
  addEdge,
  type Connection,
  type Edge,
  type EdgeChangeset,
  type Node,
  type NodeChangeset
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { Download, Play, Plus, Save, Square, Upload, Wand2, X } from "lucide-react";
import {
  api,
  subscribeRunEvents,
  type Diagnostic,
  type NodeDefinition,
  type RunDetail,
  type RunEvent,
  type Workflow
} from "./api";
import { FlowNode, type FlowNodeData } from "./FlowNode";
import { MediaPreview, PORT_COLORS, WidgetInput, asArtifact, statusBadge, useToast } from "./ui";

const nodeTypes = { flowNode: FlowNode };

interface EditorProps {
  workflowId: string | null;
  nodes: NodeDefinition[];
  onSaved: () => void;
  onOpenRun: (runId: string) => void;
}

interface RunLogLine {
  nodeId?: string;
  text: string;
  kind: "ok" | "err" | "dim" | "plain";
}

/**
 * 功能：把工作流 JSON 转成 React Flow 的 nodes/edges（含节点定义、已连线端口、初始状态）。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
function toFlowNodes(
  workflow: Workflow,
  defMap: Map<string, NodeDefinition>,
  connectedInputsByNode: Map<string, string[]>,
  onValueChange: FlowNodeData["onValueChange"]
): Node[] {
  return workflow.nodes.map((node, index) => ({
    id: node.id,
    type: "flowNode",
    position: node.position ?? { x: (index % 4) * 300, y: Math.floor(index / 4) * 220 },
    data: {
      nodeId: node.id,
      nodeType: node.type,
      definition: defMap.get(node.type),
      values: node.values ?? {},
      connectedInputs: connectedInputsByNode.get(node.id) ?? [],
      onValueChange
    } satisfies FlowNodeData
  }));
}

/**
 * 功能：把工作流边转成 React Flow Edge（贝塞尔 + 箭头 + 类型着色）。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
function toFlowEdges(workflow: Workflow, defMap: Map<string, NodeDefinition>): Edge[] {
  return workflow.edges.map((edge) => {
    const sourceDef = defMap.get(workflow.nodes.find((node) => node.id === edge.from.node)?.type ?? "");
    const portType = sourceDef?.outputs.find((port) => port.name === edge.from.port)?.type ?? "any";
    return {
      id: edge.id,
      source: edge.from.node,
      sourceHandle: edge.from.port,
      target: edge.to.node,
      targetHandle: edge.to.port,
      type: "default",
      markerEnd: { type: MarkerType.ArrowClosed, width: 14, height: 14 },
      style: { stroke: PORT_COLORS[portType] ?? "#64748b", strokeWidth: 1.6 }
    };
  });
}

/**
 * 功能：编辑器主体（需要在 ReactFlowProvider 内才能用 fitView 等实例方法，故拆出内层）。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
export default function EditorPage(props: EditorProps) {
  return (
    <ReactFlowProvider>
      <EditorInner {...props} />
    </ReactFlowProvider>
  );
}

/**
 * 功能：编辑器内层：持有工作流草稿、画布节点/连线、校验诊断、运行与日志，驱动全部交互。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
function EditorInner({ workflowId, nodes, onSaved, onOpenRun }: EditorProps) {
  const toast = useToast();
  const defMap = useMemo(() => new Map(nodes.map((def) => [def.type, def])), [nodes]);
  const [workflow, setWorkflow] = useState<Workflow | null>(null);
  const [flowNodes, setFlowNodes] = useState<Node[]>([]);
  const [flowEdges, setFlowEdges] = useState<Edge[]>([]);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [diagnostics, setDiagnostics] = useState<Diagnostic[]>([]);
  const [search, setSearch] = useState("");
  const [showQuick, setShowQuick] = useState(false);
  const [quickValues, setQuickValues] = useState<Record<string, Record<string, unknown>>>({});
  const [runId, setRunId] = useState<string | null>(null);
  const [runStatus, setRunStatus] = useState<string>("idle");
  const [guided, setGuided] = useState(false);
  /** 分步确认：按到达顺序等待确认的节点列表（与后端队列对应，队首即当前待放行节点）。 */
  const [pendingReviews, setPendingReviews] = useState<Array<{ nodeId: string; title?: string }>>([]);
  const pendingReview = pendingReviews[0] ?? null;
  const [logs, setLogs] = useState<RunLogLine[]>([]);
  const [nodeStates, setNodeStates] = useState<Record<string, { status: string; cached?: boolean; error?: string; output?: Record<string, unknown> }>>({});
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const [dirty, setDirty] = useState(false);
  const dragRef = useRef<string | null>(null);
  const logEndRef = useRef<HTMLDivElement | null>(null);
  const unsubscribeRef = useRef<(() => void) | null>(null);
  /** 当前 run 的详情刷新函数（startRun 内建立；确认放行后用它把队首刷新为下一个等待节点）。 */
  const refreshRunRef = useRef<() => void>(() => undefined);

  /** 参数变更回调：改草稿中的节点 values 并重建画布节点数据。 */
  const handleValueChange = useCallback((nodeId: string, key: string, value: unknown) => {
    setWorkflow((prev) => {
      if (!prev) {
        return prev;
      }
      setDirty(true);
      return {
        ...prev,
        nodes: prev.nodes.map((node) => (node.id === nodeId ? { ...node, values: { ...(node.values ?? {}), [key]: value } } : node))
      };
    });
  }, []);

  // 载入工作流：从 API 取 JSON（内置模板或用户工作流）。
  useEffect(() => {
    setWorkflow(null);
    setSelectedNodeId(null);
    setDiagnostics([]);
    setRunId(null);
    setRunStatus("idle");
    setPendingReviews([]);
    setLogs([]);
    setNodeStates({});
    setDirty(false);
    if (!workflowId) {
      // 新建空工作流
      setWorkflow({ schemaVersion: 1, id: "", name: "未命名工作流", nodes: [], edges: [] });
      return;
    }
    api
      .workflow(workflowId)
      .then((wf) => setWorkflow(wf))
      .catch((error: Error) => toast(`载入工作流失败：${error.message}`, "err"));
  }, [workflowId, toast]);

  // 草稿 → 画布节点/边（保留已有执行状态与输出）。
  useEffect(() => {
    if (!workflow) {
      setFlowNodes([]);
      setFlowEdges([]);
      return;
    }
    const connected = new Map<string, string[]>();
    for (const edge of workflow.edges) {
      const list = connected.get(edge.to.node) ?? [];
      list.push(edge.to.port);
      connected.set(edge.to.node, list);
    }
    setFlowNodes((prev) => {
      const positionById = new Map(prev.map((node) => [node.id, node.position]));
      return toFlowNodes(workflow, defMap, connected, handleValueChange).map((node) => {
        const existing = positionById.get(node.id);
        const state = nodeStates[node.id];
        return {
          ...node,
          position: existing ?? node.position,
          data: { ...node.data, ...(state ? { status: state.status, cached: state.cached, error: state.error, output: state.output } : {}) }
        };
      });
    });
    setFlowEdges(toFlowEdges(workflow, defMap));
  }, [workflow, defMap, handleValueChange, nodeStates]);

  // 节点执行状态变化时更新画布节点 data（不重建整个工作流）。
  useEffect(() => {
    setFlowNodes((prev) =>
      prev.map((node) => {
        const state = nodeStates[node.id];
        return state ? { ...node, data: { ...node.data, status: state.status, cached: state.cached, error: state.error, output: state.output } } : node;
      })
    );
  }, [nodeStates]);

  // 初始化快捷表单值（取自最新工作流的 core.input.brief 节点）。
  useEffect(() => {
    if (!workflow) {
      return;
    }
    const seed = workflow.nodes.find((node) => node.type === "core.input.brief");
    if (seed?.values) {
      setQuickValues({ [seed.id]: { ...seed.values } });
    }
  }, [workflow?.id]);

  useEffect(() => {
    logEndRef.current?.scrollIntoView({ block: "end" });
  }, [logs.length]);

  useEffect(() => () => unsubscribeRef.current?.(), []);

  const onNodesChange = useCallback((changes: NodeChangeset) => {
    setFlowNodes((prev) => changes.applyTo(prev));
    // 位置变化写回草稿（仅处理位置/删除类变更，避免把选择状态写进工作流）。
    const list = changes.toArray();
    const removed = new Set(list.filter((change) => change.type === "remove").map((change) => change.id));
    const positions = list.filter((change) => change.type === "position" && change.position) as Array<{ id: string; position: { x: number; y: number } }>;
    if (removed.size === 0 && positions.length === 0) {
      return;
    }
    setWorkflow((prev) => {
      if (!prev) {
        return prev;
      }
      let nextNodes = prev.nodes.filter((node) => !removed.has(node.id));
      const changed = nextNodes.length !== prev.nodes.length;
      let moved = false;
      if (positions.length > 0) {
        const posById = new Map(positions.map((change) => [change.id, change.position]));
        nextNodes = nextNodes.map((node) => {
          const position = posById.get(node.id);
          if (position && (node.position?.x !== position.x || node.position?.y !== position.y)) {
            moved = true;
            return { ...node, position };
          }
          return node;
        });
      }
      if (!changed && !moved) {
        return prev;
      }
      if (removed.size > 0) {
        return {
          ...prev,
          nodes: nextNodes,
          edges: prev.edges.filter((edge) => !removed.has(edge.from.node) && !removed.has(edge.to.node))
        };
      }
      return { ...prev, nodes: nextNodes };
    });
  }, []);

  const onEdgesChange = useCallback((changes: EdgeChangeset) => {
    setFlowEdges((prev) => changes.applyTo(prev));
    const removed = new Set(changes.toArray().filter((change) => change.type === "remove").map((change) => change.id));
    if (removed.size > 0) {
      setWorkflow((prev) => (prev ? { ...prev, edges: prev.edges.filter((edge) => !removed.has(edge.id)) } : prev));
      setDirty(true);
    }
  }, []);

  const isValidConnection = useCallback(
    (connection: Connection | Edge): boolean => {
      if (!workflow || !connection.source || !connection.target) {
        return false;
      }
      if (connection.source === connection.target) {
        return false;
      }
      // 不允许重复连接同一目标端口
      const exists = workflow.edges.some((edge) => edge.to.node === connection.target && edge.to.port === connection.targetHandle);
      if (exists) {
        toast("该输入端口已有连线；请先删除旧连线", "err");
        return false;
      }
      const sourceNode = workflow.nodes.find((node) => node.id === connection.source);
      const targetNode = workflow.nodes.find((node) => node.id === connection.target);
      const sourceDef = defMap.get(sourceNode?.type ?? "");
      const targetDef = defMap.get(targetNode?.type ?? "");
      const outPort = sourceDef?.outputs.find((port) => port.name === connection.sourceHandle);
      const inPort = targetDef?.inputs.find((port) => port.name === connection.targetHandle);
      if (!outPort || !inPort) {
        return false;
      }
      const compatible = outPort.type === inPort.type || outPort.type === "any" || inPort.type === "any";
      if (!compatible) {
        toast(`类型不匹配：${outPort.type} → ${inPort.type}`, "err");
        return false;
      }
      // 环路检测：目标是否已在源的祖先链上
      const reaches = (from: string, to: string): boolean => {
        const stack = [from];
        const seen = new Set<string>();
        while (stack.length > 0) {
          const current = stack.pop()!;
          if (current === to) {
            return true;
          }
          if (seen.has(current)) {
            continue;
          }
          seen.add(current);
          for (const edge of workflow.edges) {
            if (edge.to.node === current) {
              stack.push(edge.from.node);
            }
          }
        }
        return false;
      };
      if (reaches(connection.source, connection.target) && reaches(connection.target, connection.source)) {
        toast("该连线会形成环路", "err");
        return false;
      }
      // 具体环路检查：把新边加入后判断 target 是否能回到 source
      const wouldCycle = (() => {
        const stack = [connection.target!];
        const seen = new Set<string>();
        while (stack.length > 0) {
          const current = stack.pop()!;
          if (current === connection.source) {
            return true;
          }
          if (seen.has(current)) {
            continue;
          }
          seen.add(current);
          for (const edge of workflow.edges) {
            if (edge.from.node === current && edge.to.node !== connection.target) {
              stack.push(edge.to.node);
            }
          }
        }
        return false;
      })();
      if (wouldCycle) {
        toast("该连线会形成环路", "err");
        return false;
      }
      return true;
    },
    [workflow, defMap, toast]
  );

  const onConnect = useCallback(
    (connection: Connection) => {
      if (!workflow || !connection.source || !connection.target || !connection.sourceHandle || !connection.targetHandle) {
        return;
      }
      const edge = {
        id: `e-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
        from: { node: connection.source, port: connection.sourceHandle },
        to: { node: connection.target, port: connection.targetHandle }
      };
      setWorkflow((prev) => (prev ? { ...prev, edges: [...prev.edges, edge] } : prev));
      setDirty(true);
      setFlowEdges((prev) => addEdge({ ...connection, id: edge.id, markerEnd: { type: MarkerType.ArrowClosed } }, prev));
    },
    [workflow]
  );

  const addNode = useCallback(
    (type: string) => {
      const def = defMap.get(type);
      if (!def) {
        return;
      }
      const id = `${type.split(".").pop() ?? "n"}-${Math.random().toString(36).slice(2, 6)}`;
      const defaults: Record<string, unknown> = {};
      for (const input of def.inputs) {
        if (input.default !== undefined) {
          defaults[input.name] = input.default;
        }
      }
      const position = { x: 120 + (workflow?.nodes.length ?? 0) * 40, y: 120 + ((workflow?.nodes.length ?? 0) % 5) * 60 };
      setWorkflow((prev) => (prev ? { ...prev, nodes: [...prev.nodes, { id, type, values: defaults, position }] } : prev));
      setSelectedNodeId(id);
      setDirty(true);
    },
    [defMap, workflow?.nodes.length]
  );

  const deleteNode = useCallback((nodeId: string) => {
    setWorkflow((prev) =>
      prev
        ? {
            ...prev,
            nodes: prev.nodes.filter((node) => node.id !== nodeId),
            edges: prev.edges.filter((edge) => edge.from.node !== nodeId && edge.to.node !== nodeId)
          }
        : prev
    );
    setSelectedNodeId((current) => (current === nodeId ? null : current));
    setDirty(true);
  }, []);

  const validate = useCallback(async () => {
    if (!workflow) {
      return false;
    }
    try {
      const result = await api.validateWorkflow(workflow);
      setDiagnostics(result.diagnostics);
      return result.ok;
    } catch (error) {
      toast(`校验失败：${(error as Error).message}`, "err");
      return false;
    }
  }, [workflow, toast]);

  const save = useCallback(async () => {
    if (!workflow) {
      return;
    }
    if (workflow.builtin || workflow.id.startsWith("builtin.")) {
      // 内置/插件模板不可修改：另存为新的用户工作流
      const saved = await api.saveWorkflowAsNew({ ...workflow, name: `${workflow.name}（副本）` });
      setWorkflow(saved.workflow);
      setDirty(false);
      toast(`已另存为新工作流：${saved.workflow.name}`, "ok");
      onSaved();
      return;
    }
    try {
      const saved = await api.saveWorkflow(workflow);
      setWorkflow(saved.workflow);
      setDirty(false);
      toast("已保存", "ok");
      onSaved();
    } catch (error) {
      toast(`保存失败：${(error as Error).message}`, "err");
    }
  }, [workflow, toast, onSaved]);

  const startRun = useCallback(async (targetNodeIds?: string[]) => {
    if (!workflow) {
      return;
    }
    if (!(await validate())) {
      toast("工作流有校验错误，请先修复", "err");
      return;
    }
    if (dirty) {
      await save();
    }
    setLogs([]);
    setNodeStates({});
    setPendingReviews([]);
    refreshRunRef.current = () => undefined;
    unsubscribeRef.current?.();
    try {
      const result = await api.createRun({
        workflow,
        inputs: showQuick ? quickValues : undefined,
        ...(targetNodeIds && targetNodeIds.length > 0 ? { targetNodeIds } : {}),
        ...(guided ? { guided: true } : {})
      });
      const id = result.run.id;
      setRunId(id);
      setRunStatus("queued");
      toast(`已提交运行：${id.slice(0, 8)}`, "ok");
      const refresh = (): void => {
        api
          .run(id)
          .then((detail) => {
            setRunStatus(detail.status);
            // 后端只暴露队首等待确认节点；追问时若仍是同一个节点而本地队列已空，就放回队首。
            setPendingReviews((prev) => {
              const head = detail.pendingReviewNode;
              if (!head) {
                return [];
              }
              if (prev.length > 0 && prev[0]!.nodeId === head) {
                return prev;
              }
              return [{ nodeId: head }, ...prev.filter((item) => item.nodeId !== head)];
            });
            const next: typeof nodeStates = {};
            for (const exec of detail.executions) {
              next[exec.nodeId] = {
                status: exec.status,
                cached: exec.status === "cached",
                ...(exec.error ? { error: exec.error } : {}),
                ...(exec.output ? { output: exec.output } : {})
              };
            }
            setNodeStates(next);
          })
          .catch(() => undefined);
      };
      refreshRunRef.current = refresh;
      refresh();
      unsubscribeRef.current = subscribeRunEvents(id, (event: RunEvent) => {
        handleRunEvent(event, setLogs, setNodeStates, setRunStatus, setPendingReviews, refresh);
      });
    } catch (error) {
      toast(`提交失败：${(error as Error).message}`, "err");
    }
  }, [workflow, validate, dirty, save, showQuick, quickValues, guided, toast]);

  const cancelRun = useCallback(async () => {
    if (!runId) {
      return;
    }
    try {
      await api.cancelRun(runId);
      setPendingReviews([]);
      toast("已请求取消", "ok");
    } catch (error) {
      toast(`取消失败：${(error as Error).message}`, "err");
    }
  }, [runId, toast]);

  const confirmReview = useCallback(
    async (approved: boolean) => {
      if (!runId) {
        return;
      }
      try {
        await api.confirmRun(runId, approved);
        // 放行/拒绝的是队首；移出后若还有排队节点，刷新详情把下一个（后端队列里的新队首）顶上来。
        setPendingReviews((prev) => prev.slice(1));
        toast(approved ? "已放行，继续执行" : "已拒绝该节点", "ok");
        refreshRunRef.current();
      } catch (error) {
        toast(`确认失败：${(error as Error).message}`, "err");
      }
    },
    [runId, toast]
  );

  const selectedNode = useMemo(() => workflow?.nodes.find((node) => node.id === selectedNodeId) ?? null, [workflow, selectedNodeId]);
  const selectedDef = selectedNode ? defMap.get(selectedNode.type) : undefined;
  const briefNode = workflow?.nodes.find((node) => node.type === "core.input.brief");
  const briefDef = briefNode ? defMap.get(briefNode.type) : undefined;
  const filteredNodes = useMemo(() => {
    const q = search.trim().toLowerCase();
    return q ? nodes.filter((def) => `${def.type} ${def.title} ${def.category}`.toLowerCase().includes(q)) : nodes;
  }, [nodes, search]);
  const categories = useMemo(() => {
    const map = new Map<string, NodeDefinition[]>();
    for (const def of filteredNodes) {
      const list = map.get(def.category) ?? [];
      list.push(def);
      map.set(def.category, list);
    }
    return [...map.entries()];
  }, [filteredNodes]);

  const handleImport = (event: React.ChangeEvent<HTMLInputElement>): void => {
    const file = event.target.files?.[0];
    if (!file) {
      return;
    }
    file
      .text()
      .then((text) => {
        const parsed = JSON.parse(text) as Workflow;
        if (!Array.isArray(parsed.nodes)) {
          throw new Error("不是有效的工作流 JSON");
        }
        return api.importWorkflow(parsed);
      })
      .then((result) => {
        toast(`已导入：${result.workflow.name}`, "ok");
        onSaved();
        setWorkflow(result.workflow);
      })
      .catch((error: Error) => toast(`导入失败：${error.message}`, "err"));
    event.target.value = "";
  };

  if (!workflow) {
    return <div className="page muted">载入工作流…</div>;
  }

  const errorCount = diagnostics.filter((diag) => diag.severity === "error").length;
  const warningCount = diagnostics.filter((diag) => diag.severity === "warning").length;

  return (
    <div className="editor-layout">
      {/* 左：节点面板 */}
      <aside className="side-panel">
        <div className="side-panel-header">
          <span>节点</span>
          <input className="input" style={{ width: 140 }} placeholder="搜索节点…" value={search} onChange={(event) => setSearch(event.target.value)} />
        </div>
        <div className="side-panel-body">
          {categories.map(([category, defs]) => (
            <div key={category}>
              <div className="palette-cat">{category}</div>
              {defs.map((def) => (
                <div
                  key={def.type}
                  className="palette-item"
                  draggable
                  onDragStart={(event) => {
                    dragRef.current = def.type;
                    event.dataTransfer.setData("application/aivideo-node", def.type);
                  }}
                  onDoubleClick={() => addNode(def.type)}
                  title={`${def.description ?? def.type}\n双击或拖到画布添加`}
                >
                  <div className="t">{def.title}</div>
                  <div className="s">{def.type}</div>
                  <div className="row" style={{ marginTop: 4, flexWrap: "wrap" }}>
                    {def.flags?.remote && <span className="badge warn" title="可能调用远端模型并产生费用（未配置远端模型时本地兜底）">远端</span>}
                    {def.flags?.isOutput && <span className="badge ok">输出</span>}
                    {def.flags?.review && <span className="badge info">人工确认</span>}
                  </div>
                </div>
              ))}
            </div>
          ))}
        </div>
      </aside>

      {/* 中：工具条 + 画布 + 运行面板 */}
      <div className="editor-canvas">
        <div className="editor-toolbar">
          <input
            className="wf-name"
            value={workflow.name}
            onChange={(event) => {
              setWorkflow({ ...workflow, name: event.target.value });
              setDirty(true);
            }}
          />
          {(workflow.builtin || workflow.id.startsWith("builtin.")) && <span className="badge">模板</span>}
          {dirty && <span className="badge warn">未保存</span>}
          <button className="btn sm" onClick={() => void validate()} title="校验节点类型/端口/类型/环路">
            校验
          </button>
          {diagnostics.length > 0 && (
            <span className={errorCount > 0 ? "badge err" : "badge warn"}>
              {errorCount} 错误 / {warningCount} 警告
            </span>
          )}
          {briefNode && (
            <button className={`btn sm${showQuick ? " primary" : ""}`} onClick={() => setShowQuick((v) => !v)} title="以表单方式填写输入简报">
              <Wand2 size={13} /> 快捷出片
            </button>
          )}
          <div className="spacer" />
          <button className="btn sm" onClick={() => addNode("core.input.brief")} title="添加节点">
            <Plus size={13} /> 节点
          </button>
          <button className="btn sm" onClick={() => void save()} title="保存（内置模板会另存为副本）">
            <Save size={13} /> 保存
          </button>
          <a className="btn sm" href={workflow.id ? api.exportWorkflowUrl(workflow.id) : undefined} title="导出 JSON" onClick={(event) => !workflow.id && event.preventDefault()}>
            <Download size={13} /> 导出
          </a>
          <label className="btn sm" title="导入工作流 JSON">
            <Upload size={13} /> 导入
            <input type="file" accept=".json" hidden onChange={handleImport} />
          </label>
          <button
            className={`btn sm${guided ? " primary" : ""}`}
            onClick={() => setGuided((value) => !value)}
            title="分步确认：每个节点执行前暂停，等你在运行面板里放行或拒绝"
          >
            {guided ? "分步确认：开" : "分步确认：关"}
          </button>
          {runStatus === "running" || runStatus === "queued" || runStatus === "waiting" ? (
            <button className="btn sm danger" onClick={() => void cancelRun()}>
              <Square size={12} /> 取消
            </button>
          ) : (
            <button className="btn sm primary" onClick={() => void startRun()}>
              <Play size={13} /> 运行
            </button>
          )}
          {runId && (
            <button className="btn sm" onClick={() => onOpenRun(runId)} title="打开运行详情">
              运行详情
            </button>
          )}
        </div>

        {showQuick && briefNode && briefDef && (
          <div className="quick-banner" style={{ margin: "10px 12px 0" }}>
            <div className="row">
              <strong>快捷出片</strong>
              <span className="dim">填好后点右上角「运行」；对应画布里的「{briefDef.title}」节点</span>
              <div className="spacer" />
              <button className="btn ghost sm" onClick={() => setShowQuick(false)}>
                <X size={13} />
              </button>
            </div>
            <div className="quick-form">
              {briefDef.inputs
                .filter((input) => input.widget)
                .map((input) => (
                  <div className="field" key={input.name} style={{ marginBottom: 0 }}>
                    <label>{input.name}</label>
                    <WidgetInput
                      spec={input}
                      value={quickValues[briefNode.id]?.[input.name] ?? briefNode.values?.[input.name]}
                      onChange={(next) => {
                        setQuickValues((prev) => ({ ...prev, [briefNode.id]: { ...(prev[briefNode.id] ?? {}), [input.name]: next } }));
                        handleValueChange(briefNode.id, input.name, next);
                      }}
                    />
                  </div>
                ))}
            </div>
          </div>
        )}

        {diagnostics.length > 0 && (
          <div style={{ padding: "8px 12px", borderBottom: "1px solid var(--line)", maxHeight: 92, overflow: "auto", background: "var(--bg-1)" }}>
            {diagnostics.map((diag, index) => (
              <div key={index} className={diag.severity === "error" ? "log-line err" : "log-line dim"}>
                {diag.severity === "error" ? "✗" : "⚠"} [{diag.code}] {diag.message}
              </div>
            ))}
          </div>
        )}

        <div
          className="flow-wrap"
          onDragOver={(event) => event.preventDefault()}
          onDrop={(event) => {
            const type = event.dataTransfer.getData("application/aivideo-node") || dragRef.current;
            if (type) {
              addNode(type);
            }
            dragRef.current = null;
          }}
        >
          <ReactFlow
            nodes={flowNodes}
            edges={flowEdges}
            nodeTypes={nodeTypes}
            onNodesChange={onNodesChange}
            onEdgesChange={onEdgesChange}
            onConnect={onConnect}
            isValidConnection={isValidConnection}
            onNodeClick={(_event, node) => setSelectedNodeId(node.id)}
            onPaneClick={() => setSelectedNodeId(null)}
            fitView
            minZoom={0.2}
            maxZoom={2}
            proOptions={{ hideAttribution: true }}
            defaultEdgeOptions={{ type: "default" }}
          >
            <Background variant={BackgroundVariant.Dots} gap={22} size={1} color="#1c2838" />
            <Controls />
            <MiniMap pannable zoomable nodeColor={(node) => {
              const data = node.data as FlowNodeData | undefined;
              return data?.definition ? "#3b4f6b" : "#7f1d1d";
            }} />
          </ReactFlow>
        </div>

        {/* 运行面板 */}
        <div className="run-panel">
          <div className="run-panel-header">
            <strong>运行</strong>
            {runId ? (
              <>
                <span className={statusBadge(runStatus)}>{runStatus}</span>
                <span className="mono dim">{runId.slice(0, 8)}</span>
              </>
            ) : (
              <span className="dim">尚未运行</span>
            )}
            <div className="spacer" />
            {pendingReview && (
              <span className="row" style={{ gap: 6 }}>
                <span className="badge warn">
                  等待确认：{pendingReview.title ?? pendingReview.nodeId}
                  {pendingReviews.length > 1 ? `（还有 ${pendingReviews.length - 1} 个）` : ""}
                </span>
                <button className="btn sm primary" onClick={() => void confirmReview(true)}>
                  放行
                </button>
                <button className="btn sm danger" onClick={() => void confirmReview(false)}>
                  拒绝
                </button>
              </span>
            )}
            {runId && (
              <button className="btn ghost sm" onClick={() => onOpenRun(runId)}>
                详情
              </button>
            )}
          </div>
          <div className="run-panel-body">
            {logs.length === 0 && <div className="log-line dim">点击「运行」后这里显示节点日志与进度</div>}
            {logs.map((line, index) => (
              <div key={index} className={`log-line ${line.kind === "plain" ? "" : line.kind}`}>
                {line.nodeId ? `[${line.nodeId}] ` : ""}
                {line.text}
              </div>
            ))}
            <div ref={logEndRef} />
          </div>
        </div>
      </div>

      {/* 右：检查器 */}
      <aside className="side-panel right">
        <div className="side-panel-header">
          <span>检查器</span>
          {selectedNode && (
            <>
              <button className="btn sm" onClick={() => void startRun([selectedNode.id])} title="只运行到选中的节点（其上游按依赖执行，其余分支不跑）">
                <Play size={12} /> 运行到此处
              </button>
              <button className="btn sm danger" onClick={() => deleteNode(selectedNode.id)} title="删除节点">
                删除
              </button>
            </>
          )}
        </div>
        <div className="side-panel-body">
          {!selectedNode || !selectedDef ? (
            <div className="muted">在画布上点选一个节点查看/编辑参数；工作流信息见下方。</div>
          ) : (
            <>
              <div className="row" style={{ marginBottom: 8 }}>
                <strong>{selectedDef.title}</strong>
                <span className="badge">{selectedDef.category}</span>
                {selectedDef.flags?.remote && <span className="badge warn" title="可能调用远端模型并产生费用（未配置远端模型时本地兜底）">远端</span>}
              </div>
              <div className="mono dim" style={{ marginBottom: 4 }}>{selectedDef.type}</div>
              {selectedDef.description && <div className="muted" style={{ marginBottom: 12 }}>{selectedDef.description}</div>}
              {selectedDef.inputs.map((input) => {
                const connected = workflow.edges.some((edge) => edge.to.node === selectedNode.id && edge.to.port === input.name);
                return (
                  <div className="field" key={input.name}>
                    <label>
                      {input.name} <span className="dim">({input.type})</span>
                      {input.required && !connected && !input.widget && <span style={{ color: "var(--err)" }}> *必填</span>}
                      {connected && <span className="badge info" style={{ marginLeft: 6 }}>已连线</span>}
                    </label>
                    {connected ? (
                      <div className="dim">值来自上游连线</div>
                    ) : input.widget ? (
                      <WidgetInput spec={input} value={workflow.nodes.find((n) => n.id === selectedNode.id)?.values?.[input.name]} onChange={(next) => handleValueChange(selectedNode.id, input.name, next)} />
                    ) : (
                      <div className="dim">连线输入（未连接）</div>
                    )}
                    {input.description && <div className="hint">{input.description}</div>}
                  </div>
                );
              })}
              {nodeStates[selectedNode.id]?.error && <div className="error-line">{nodeStates[selectedNode.id]!.error}</div>}
              {nodeStates[selectedNode.id]?.output && (
                <div style={{ marginTop: 14 }}>
                  <div className="palette-cat">本次输出</div>
                  {Object.entries(nodeStates[selectedNode.id]!.output!).map(([key, value]) => {
                    const refValue = asArtifact(value);
                    return (
                      <div key={key} className="output-card">
                        <h3>{key}</h3>
                        {refValue ? (
                          <>
                            <MediaPreview refValue={refValue} />
                            <div className="mono dim" style={{ marginTop: 4 }}>
                              {refValue.mime} · {refValue.size} B
                            </div>
                          </>
                        ) : (
                          <pre>{previewValue(value)}</pre>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </>
          )}
          <hr style={{ border: "none", borderTop: "1px solid var(--line)", margin: "16px 0" }} />
          <div className="field">
            <label>工作流名称</label>
            <input
              className="input"
              value={workflow.name}
              onChange={(event) => {
                setWorkflow({ ...workflow, name: event.target.value });
                setDirty(true);
              }}
            />
          </div>
          <div className="field">
            <label>描述</label>
            <textarea
              className="textarea"
              rows={3}
              value={workflow.description ?? ""}
              onChange={(event) => {
                setWorkflow({ ...workflow, description: event.target.value });
                setDirty(true);
              }}
            />
          </div>
          <div className="dim">
            {workflow.nodes.length} 个节点 · {workflow.edges.length} 条连线
          </div>
        </div>
      </aside>
    </div>
  );
}

/**
 * 功能：把非媒体输出值格式化为可读文本（JSON 优先，长文本截断）。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
function previewValue(value: unknown): string {
  if (typeof value === "string") {
    return value.length > 2000 ? `${value.slice(0, 2000)}…` : value;
  }
  try {
    const text = JSON.stringify(value, null, 2);
    return text && text.length > 2000 ? `${text.slice(0, 2000)}…` : text ?? String(value);
  } catch {
    return String(value);
  }
}

/**
 * 功能：把 SSE 事件转成运行日志/节点状态；控制台加载器刷新 run 详情时也会走这里。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
function handleRunEvent(
  event: RunEvent,
  setLogs: React.Dispatch<React.SetStateAction<RunLogLine[]>>,
  setNodeStates: React.Dispatch<React.SetStateAction<Record<string, { status: string; cached?: boolean; error?: string; output?: Record<string, unknown> }>>>,
  setRunStatus: React.Dispatch<React.SetStateAction<string>>,
  setPendingReviews: React.Dispatch<React.SetStateAction<Array<{ nodeId: string; title?: string }>>>,
  refresh: () => void
): void {
  const push = (line: RunLogLine): void => {
    setLogs((prev) => [...prev.slice(-400), line]);
  };
  switch (event.type) {
    case "run.started":
      push({ text: "运行开始", kind: "dim" });
      setRunStatus("running");
      break;
    case "node.review":
      if (event.nodeId) {
        setNodeStates((prev) => ({ ...prev, [event.nodeId!]: { ...(prev[event.nodeId!] ?? {}), status: "waiting" } }));
        const nodeId = event.nodeId;
        const title = event.title;
        setPendingReviews((prev) => (prev.some((item) => item.nodeId === nodeId) ? prev : [...prev, { nodeId, ...(title ? { title } : {}) }]));
      } else {
        setPendingReviews((prev) => [...prev, { nodeId: "" }]);
      }
      setRunStatus("waiting");
      push({ nodeId: event.nodeId, text: `等待人工确认：${event.title ?? event.nodeType ?? ""}`, kind: "dim" });
      break;
    case "node.started":
      if (event.nodeId) {
        setNodeStates((prev) => ({ ...prev, [event.nodeId!]: { ...(prev[event.nodeId!] ?? {}), status: "running" } }));
        setPendingReviews((prev) => prev.filter((item) => item.nodeId !== event.nodeId));
      }
      push({ nodeId: event.nodeId, text: "开始执行", kind: "dim" });
      break;
    case "node.progress":
      if (event.nodeId) {
        setNodeStates((prev) => ({ ...prev, [event.nodeId!]: { ...(prev[event.nodeId!] ?? {}), status: "running" } }));
      }
      break;
    case "node.log":
      push({ nodeId: event.nodeId, text: event.message ?? "", kind: "plain" });
      break;
    case "node.finished":
      if (event.nodeId) {
        setNodeStates((prev) => ({
          ...prev,
          [event.nodeId!]: { status: event.cached ? "cached" : "done", cached: event.cached, output: event.output }
        }));
      }
      push({ nodeId: event.nodeId, text: event.cached ? "命中缓存" : "完成", kind: "ok" });
      break;
    case "node.failed":
      if (event.nodeId) {
        setNodeStates((prev) => ({ ...prev, [event.nodeId!]: { status: "failed", error: event.error } }));
      }
      push({ nodeId: event.nodeId, text: `失败：${event.error ?? ""}`, kind: "err" });
      break;
    case "node.skipped":
      if (event.nodeId) {
        setNodeStates((prev) => ({ ...prev, [event.nodeId!]: { status: "skipped" } }));
        setPendingReviews((prev) => prev.filter((item) => item.nodeId !== event.nodeId));
      }
      push({ nodeId: event.nodeId, text: `跳过：${event.reason ?? ""}`, kind: "dim" });
      break;
    case "run.finished":
      setRunStatus("done");
      setPendingReviews([]);
      push({ text: "运行完成", kind: "ok" });
      refresh();
      break;
    case "run.failed":
      setRunStatus("failed");
      setPendingReviews([]);
      push({ text: `运行失败：${event.error ?? ""}`, kind: "err" });
      refresh();
      break;
    case "run.cancelled":
      setRunStatus("cancelled");
      setPendingReviews([]);
      push({ text: "运行已取消", kind: "dim" });
      refresh();
      break;
    default:
      break;
  }
}

/** 重新导出给类型检查（RunDetail 仅用于刷新细节语义）。 */
export type { RunDetail };
