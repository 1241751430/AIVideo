/**
 * @file RunsPage.tsx
 * @author zhangbaohong
 * @date 2026-12-28
 * @description 运行历史与详情：列表（状态/成本/时间）、详情（节点时间线/日志/输出预览下载）、取消、重试失败节点、删除。
 * @see https://github.com/1241751430/AIVideo.git
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { RefreshCw, Trash2 } from "lucide-react";
import {
  api,
  subscribeRunEvents,
  type ArtifactRef,
  type NodeDefinition,
  type RunDetail,
  type RunEvent,
  type RunListItem
} from "./api";
import { FlowNodeData } from "./FlowNode";
import { MediaPreview, asArtifact, statusBadge, timeAgo, useToast } from "./ui";

export interface RunsProps {
  selectedRunId: string | null;
  onSelect: (runId: string | null) => void;
  nodes: NodeDefinition[];
}

/**
 * 功能：按节点类型取端口类型（用于把输出端口名映射出正确类型）。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
function outputPortType(nodes: NodeDefinition[], nodeType: string, port: string): string {
  const def = nodes.find((item) => item.type === nodeType);
  return def?.outputs.find((item) => item.name === port)?.type ?? "any";
}

/**
 * 功能：运行历史 + 运行详情两栏页面：左侧列表，右侧详情（含 SSE 实时日志）。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
export default function RunsPage({ selectedRunId, onSelect, nodes }: RunsProps) {
  const toast = useToast();
  const [runs, setRuns] = useState<RunListItem[]>([]);
  const [detail, setDetail] = useState<RunDetail | null>(null);
  const [logs, setLogs] = useState<Array<{ text: string; kind: string; nodeId?: string }>>([]);
  const unsubRef = useRef<(() => void) | null>(null);
  const logEndRef = useRef<HTMLDivElement | null>(null);
  const defMap = useMemo(() => new Map(nodes.map((def) => [def.type, def])), [nodes]);

  const reloadList = useCallback(() => {
    api
      .runs(100)
      .then((res) => setRuns(res.runs))
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    reloadList();
    const timer = window.setInterval(reloadList, 4000);
    return () => window.clearInterval(timer);
  }, [reloadList]);

  const loadDetail = useCallback(
    (id: string) => {
      api
        .run(id)
        .then((res) => setDetail(res))
        .catch((error: Error) => toast(`加载运行详情失败：${error.message}`, "err"));
    },
    [toast]
  );

  useEffect(() => {
    unsubRef.current?.();
    setLogs([]);
    setDetail(null);
    if (!selectedRunId) {
      return;
    }
    loadDetail(selectedRunId);
    unsubRef.current = subscribeRunEvents(selectedRunId, (event: RunEvent) => {
      const push = (text: string, kind: string, nodeId?: string): void => setLogs((prev) => [...prev.slice(-600), { text, kind, ...(nodeId ? { nodeId } : {}) }]);
      switch (event.type) {
        case "node.started":
          push("开始执行", "dim", event.nodeId);
          break;
        case "node.log":
          push(event.message ?? "", "plain", event.nodeId);
          break;
        case "node.finished":
          push(event.cached ? "命中缓存" : "完成", "ok", event.nodeId);
          loadDetail(selectedRunId);
          break;
        case "node.failed":
          push(`失败：${event.error ?? ""}`, "err", event.nodeId);
          loadDetail(selectedRunId);
          break;
        case "node.review":
          push(`等待人工确认：${event.title ?? event.nodeType ?? ""}`, "dim", event.nodeId);
          loadDetail(selectedRunId);
          break;
        case "node.skipped":
          push(`跳过：${event.reason ?? ""}`, "dim", event.nodeId);
          break;
        case "run.finished":
          push("运行完成", "ok");
          loadDetail(selectedRunId);
          reloadList();
          break;
        case "run.failed":
          push(`运行失败：${event.error ?? ""}`, "err");
          loadDetail(selectedRunId);
          reloadList();
          break;
        case "run.cancelled":
          push("运行已取消", "dim");
          loadDetail(selectedRunId);
          reloadList();
          break;
        default:
          break;
      }
    });
    return () => {
      unsubRef.current?.();
      unsubRef.current = null;
    };
  }, [selectedRunId, loadDetail, reloadList]);

  useEffect(() => {
    logEndRef.current?.scrollIntoView({ block: "end" });
  }, [logs.length]);

  /** 输出节点（isOutput）的产物按端口收集，供用户直接预览。 */
  const outputCards = useMemo(() => {
    if (!detail) {
      return [] as Array<{ nodeId: string; title: string; port: string; type: string; value: unknown }>;
    }
    const cards: Array<{ nodeId: string; title: string; port: string; type: string; value: unknown }> = [];
    for (const exec of detail.executions) {
      if (exec.status !== "done" && exec.status !== "cached") {
        continue;
      }
      const def = defMap.get(exec.nodeType);
      const isOutput = def?.flags?.isOutput === true;
      const isDeliver = exec.nodeType === "core.deliver.package";
      if (!isOutput && !isDeliver) {
        continue;
      }
      for (const [port, value] of Object.entries(exec.output ?? {})) {
        if (value === null || value === undefined) {
          continue;
        }
        cards.push({ nodeId: exec.nodeId, title: def?.title ?? exec.nodeType, port, type: outputPortType(nodes, exec.nodeType, port), value });
      }
    }
    return cards;
  }, [detail, nodes, defMap]);

  const cancel = async (): Promise<void> => {
    if (!detail) {
      return;
    }
    try {
      await api.cancelRun(detail.id);
      toast("已请求取消", "ok");
    } catch (error) {
      toast((error as Error).message, "err");
    }
  };

  const confirm = async (approved: boolean): Promise<void> => {
    if (!detail) {
      return;
    }
    try {
      await api.confirmRun(detail.id, approved);
      toast(approved ? "已放行" : "已拒绝", "ok");
      loadDetail(detail.id);
    } catch (error) {
      toast((error as Error).message, "err");
    }
  };

  const retry = async (): Promise<void> => {
    if (!detail) {
      return;
    }
    try {
      await api.retryRun(detail.id);
      toast("已重新入队（只重跑失败节点，其余命中缓存）", "ok");
      loadDetail(detail.id);
    } catch (error) {
      toast((error as Error).message, "err");
    }
  };

  const remove = async (id: string): Promise<void> => {
    try {
      await api.deleteRun(id);
      if (selectedRunId === id) {
        onSelect(null);
      }
      reloadList();
    } catch (error) {
      toast((error as Error).message, "err");
    }
  };

  return (
    <div className="page">
      <div className="page-title">
        <h1>运行记录</h1>
        <button className="btn sm" onClick={reloadList}>
          <RefreshCw size={13} /> 刷新
        </button>
      </div>
      <div className="run-detail-layout">
        <div className="card" style={{ padding: 8, maxHeight: "calc(100vh - 160px)", overflow: "auto" }}>
          {runs.length === 0 && <div className="muted" style={{ padding: 10 }}>暂无运行记录</div>}
          {runs.map((run) => (
            <div
              key={run.id}
              onClick={() => onSelect(run.id)}
              style={{
                padding: "9px 10px",
                borderBottom: "1px solid var(--line-soft)",
                cursor: "pointer",
                background: run.id === selectedRunId ? "var(--bg-2)" : "transparent",
                borderRadius: 8
              }}
            >
              <div className="row">
                <strong style={{ flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{run.workflowName}</strong>
                <span className={statusBadge(run.status)}>{run.status}</span>
              </div>
              <div className="row dim" style={{ fontSize: 11, marginTop: 3 }}>
                <span>{run.id.slice(0, 8)}</span>
                <span>·</span>
                <span>{timeAgo(run.createdAt)}</span>
                {run.costUsd > 0 && (
                  <>
                    <span>·</span>
                    <span>${run.costUsd.toFixed(4)}</span>
                  </>
                )}
                <div className="spacer" />
                <button
                  className="btn sm ghost danger"
                  onClick={(event) => {
                    event.stopPropagation();
                    void remove(run.id);
                  }}
                  title="删除记录"
                >
                  <Trash2 size={12} />
                </button>
              </div>
            </div>
          ))}
        </div>

        <div>
          {!detail ? (
            <div className="card muted">选择左侧一条运行记录查看详情</div>
          ) : (
            <>
              <div className="card" style={{ marginBottom: 14 }}>
                <div className="row wrap">
                  <h1 style={{ margin: 0, fontSize: 16 }}>{detail.workflow.name}</h1>
                  <span className={statusBadge(detail.status)}>{detail.status}</span>
                  <span className="mono dim">{detail.id}</span>
                  <div className="spacer" />
                  {detail.costUsd > 0 && <span className="badge warn">成本 ${detail.costUsd.toFixed(4)}</span>}
                  {detail.status === "waiting" && detail.pendingReviewNode && (
                    <>
                      <span className="badge warn">等待确认：{detail.pendingReviewNode}</span>
                      <button className="btn sm primary" onClick={() => void confirm(true)}>
                        放行
                      </button>
                      <button className="btn sm danger" onClick={() => void confirm(false)}>
                        拒绝
                      </button>
                    </>
                  )}
                  {(detail.status === "running" || detail.status === "queued" || detail.status === "waiting") && (
                    <button className="btn sm danger" onClick={() => void cancel()}>
                      取消
                    </button>
                  )}
                  {(detail.status === "failed" || detail.status === "cancelled") && (
                    <button className="btn sm" onClick={() => void retry()}>
                      重试失败节点
                    </button>
                  )}
                  <button className="btn sm" onClick={() => loadDetail(detail.id)}>
                    刷新
                  </button>
                </div>
                {detail.error && <div className="error-line" style={{ marginTop: 8 }}>{detail.error}</div>}
                <div className="row dim" style={{ marginTop: 8, fontSize: 11.5 }}>
                  <span>创建 {timeAgo(detail.createdAt)}</span>
                  {detail.finishedAt && (
                    <>
                      <span>·</span>
                      <span>结束 {timeAgo(detail.finishedAt)}</span>
                    </>
                  )}
                  {detail.profile && (
                    <>
                      <span>·</span>
                      <span>profile {detail.profile}</span>
                    </>
                  )}
                  {detail.queuePosition && <span>· 队列第 {detail.queuePosition} 位</span>}
                </div>
              </div>

              {outputCards.length > 0 && (
                <div className="card output-card">
                  <h3>交付产物</h3>
                  {outputCards.map((card, index) => {
                    const refValue = asArtifact(card.value);
                    return (
                      <div key={index} style={{ marginBottom: 14 }}>
                        <div className="row" style={{ marginBottom: 6 }}>
                          <strong>{card.title}</strong>
                          <span className="badge">{card.port}</span>
                          <span className="dim mono">{card.type}</span>
                        </div>
                        {refValue ? (
                          <>
                            <MediaPreview refValue={refValue} />
                            <div className="row" style={{ marginTop: 6 }}>
                              <a className="btn sm" href={api.artifactUrl(refValue.id)} download={refValue.name ?? "download"}>
                                下载 {refValue.name ?? refValue.id.slice(0, 10)}
                              </a>
                              <span className="mono dim">
                                {refValue.mime} · {(refValue.size / 1024 / 1024).toFixed(2)} MB
                              </span>
                            </div>
                          </>
                        ) : (
                          <pre>{JSON.stringify(card.value, null, 2).slice(0, 3000)}</pre>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}

              <div className="card" style={{ marginBottom: 14 }}>
                <h3 style={{ margin: "0 0 10px", fontSize: 13 }}>节点执行</h3>
                <div className="exec-list">
                  {detail.executions.map((exec) => (
                    <div key={exec.nodeId} className="exec-item">
                      <span className={statusBadge(exec.status)}>{exec.status}</span>
                      <span className="name" title={exec.nodeType}>
                        {defMap.get(exec.nodeType)?.title ?? exec.nodeType}
                      </span>
                      <span className="mono dim">{exec.nodeId}</span>
                      {exec.error && (
                        <span className="dim" style={{ color: "var(--err)", maxWidth: 320, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontSize: 11.5 }} title={exec.error}>
                          {exec.error}
                        </span>
                      )}
                      {exec.startedAt && exec.finishedAt && (
                        <span className="dim mono" style={{ fontSize: 11 }}>
                          {((new Date(exec.finishedAt).getTime() - new Date(exec.startedAt).getTime()) / 1000).toFixed(1)}s
                        </span>
                      )}
                    </div>
                  ))}
                </div>
              </div>

              <div className="card">
                <h3 style={{ margin: "0 0 10px", fontSize: 13 }}>实时日志</h3>
                <div className="run-panel-body" style={{ maxHeight: 300, padding: 0 }}>
                  {logs.length === 0 && <div className="log-line dim">（订阅事件流中…已完成的运行可查看上面的节点状态）</div>}
                  {logs.map((line, index) => (
                    <div key={index} className={`log-line ${line.kind}`}>
                      {line.nodeId ? `[${line.nodeId}] ` : ""}
                      {line.text}
                    </div>
                  ))}
                  <div ref={logEndRef} />
                </div>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

/** 类型导出（由 EditorPage 复用的节点 data 类型；避免未使用告警）。 */
export type { FlowNodeData, ArtifactRef };
