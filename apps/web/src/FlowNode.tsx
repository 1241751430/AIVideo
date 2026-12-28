/**
 * @file FlowNode.tsx
 * @author zhangbaohong
 * @date 2026-12-28
 * @description 画布自定义节点：类型着色端口、内联参数控件、执行状态徽标与媒体缩略图。
 * @see https://github.com/1241751430/AIVideo.git
 */
import { memo } from "react";
import { Handle, Position, type NodeProps } from "@xyflow/react";
import type { NodeDefinition } from "./api";
import { CATEGORY_COLORS, PORT_COLORS, WidgetInput, asArtifact, statusBadge } from "./ui";

export interface FlowNodeData extends Record<string, unknown> {
  nodeId: string;
  definition: NodeDefinition | undefined;
  nodeType: string;
  values: Record<string, unknown>;
  status?: string;
  error?: string;
  cached?: boolean;
  /** 已连线占用的输入端口：这些端口不显示内联控件。 */
  connectedInputs: string[];
  output?: Record<string, unknown>;
  onValueChange: (nodeId: string, key: string, value: unknown) => void;
}

/**
 * 功能：自定义节点渲染：节点头（分类色点 + 标题 + 状态）、端口行（左入右出，含句柄）、内联控件、输出缩略图。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
function FlowNodeInner({ data, selected }: NodeProps & { data: FlowNodeData }) {
  const def = data.definition;
  const categoryColor = def ? CATEGORY_COLORS[def.category] ?? "#64748b" : "#64748b";
  const status = data.status;
  const thumb = def
    ? Object.values(data.output ?? {})
        .map((value) => asArtifact(value))
        .find((ref) => ref && (ref.mime.startsWith("image/") || ref.mime.startsWith("video/")))
    : null;
  const thumbUrl = thumb ? `/api/artifacts/${thumb.id}/content` : null;

  return (
    <div className={`rf-node${selected ? " selected" : ""}`}>
      <div className="rf-node-head">
        <span className="rf-node-dot" style={{ background: categoryColor }} />
        <span className="title" title={def?.description ?? data.nodeType}>
          {def?.title ?? "缺失节点"}
        </span>
        {status && <span className={statusBadge(data.cached ? "cached" : status)}>{data.cached ? "缓存" : status}</span>}
      </div>
      <div className="rf-node-body">
        {!def && <div className="rf-port-row dim">类型 {data.nodeType} 未加载（缺插件？）</div>}
        {(def?.inputs ?? []).map((input) => {
          const connected = data.connectedInputs.includes(input.name);
          const showWidget = !connected && input.widget;
          return (
            <div key={`in-${input.name}`} style={{ position: "relative" }}>
              <Handle
                id={input.name}
                type="target"
                position={Position.Left}
                style={{ background: PORT_COLORS[input.type] ?? "#94a3b8", width: 9, height: 9, top: showWidget ? 12 : "50%" }}
              />
              {showWidget ? (
                <div style={{ padding: "3px 12px 4px 14px" }}>
                  <div className="port-name" style={{ marginBottom: 2 }}>
                    {input.name}
                    {input.required && <span style={{ color: "var(--err)" }}> *</span>}
                  </div>
                  <WidgetInput
                    spec={input}
                    value={data.values[input.name]}
                    onChange={(next) => data.onValueChange(data.nodeId, input.name, next)}
                  />
                </div>
              ) : (
                <div className="rf-port-row" style={{ paddingLeft: 14 }}>
                  <span className="port-name">
                    {input.name}
                    {input.required && <span style={{ color: "var(--err)" }}> *</span>}
                  </span>
                  <span className="port-type">{input.type}</span>
                </div>
              )}
            </div>
          );
        })}
        {(def?.outputs ?? []).map((output) => (
          <div key={`out-${output.name}`} className="rf-port-row" style={{ justifyContent: "flex-end", paddingRight: 14 }}>
            <span className="port-type" style={{ marginLeft: 0, marginRight: 6 }}>
              {output.type}
            </span>
            <span className="port-name">{output.name}</span>
            <Handle
              id={output.name}
              type="source"
              position={Position.Right}
              style={{ background: PORT_COLORS[output.type] ?? "#94a3b8", width: 9, height: 9 }}
            />
          </div>
        ))}
      </div>
      {thumbUrl && (
        <div className="rf-node-thumb">
          {thumb?.mime.startsWith("video/") ? (
            <video src={thumbUrl} muted preload="metadata" />
          ) : (
            <img src={thumbUrl} alt="" loading="lazy" />
          )}
        </div>
      )}
      {status === "failed" && data.error && (
        <div className="rf-node-status failed" title={data.error}>
          {data.error.slice(0, 48)}
        </div>
      )}
    </div>
  );
}

export const FlowNode = memo(FlowNodeInner);
