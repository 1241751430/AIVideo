/**
 * @file ui.tsx
 * @author zhangbaohong
 * @date 2026-12-28
 * @description 工作台共享 UI 小件：toast 上下文、状态徽标配色、产物预览（图片/视频/音频/JSON/文本）与参数控件渲染。
 * @see https://github.com/1241751430/AIVideo.git
 */
import { createContext, useContext, useMemo, useRef, useState, type ReactNode } from "react";
import { api, type ArtifactRef, type PortSpec } from "./api";

/** 端口类型 → 颜色（与节点头/端口点共用，一眼看出类型）。 */
export const PORT_COLORS: Record<string, string> = {
  text: "#60a5fa",
  number: "#a78bfa",
  boolean: "#f472b6",
  json: "#94a3b8",
  any: "#94a3b8",
  image: "#34d399",
  video: "#f59e0b",
  audio: "#22d3ee",
  brief: "#818cf8",
  script: "#c084fc",
  storyboard: "#f0abfc",
  shot: "#f0abfc",
  "shot[]": "#f0abfc",
  captions: "#38bdf8",
  manifest: "#fb923c",
  skill: "#a3e635",
  license: "#fda4af",
  deliverable: "#4ade80"
};

/** 节点分类 → 颜色。 */
export const CATEGORY_COLORS: Record<string, string> = {
  输入: "#60a5fa",
  脚本: "#a78bfa",
  素材: "#34d399",
  声音: "#22d3ee",
  后期: "#fb923c",
  评审: "#f472b6",
  交付: "#4ade80",
  示例: "#facc15"
};

/**
 * 功能：状态徽标的样式类（done/cached/failed/running/skipped/queued）。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
export function statusBadge(status: string): string {
  switch (status) {
    case "done":
    case "loaded":
      return "badge ok";
    case "cached":
    case "waiting":
      return "badge info";
    case "running":
      return "badge info";
    case "failed":
    case "error":
      return "badge err";
    case "cancelled":
    case "skipped":
    case "incompatible":
      return "badge warn";
    default:
      return "badge";
  }
}

interface Toast {
  id: number;
  kind: "ok" | "err";
  text: string;
}

const ToastContext = createContext<(text: string, kind?: "ok" | "err") => void>(() => undefined);

/**
 * 功能：Toast 提供者：统一右下角提示并自动 4 秒消失。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const push = useMemo(
    () => (text: string, kind: "ok" | "err" = "ok") => {
      const id = Date.now() + Math.random();
      setToasts((prev) => [...prev, { id, kind, text }]);
      setTimeout(() => setToasts((prev) => prev.filter((item) => item.id !== id)), 4200);
    },
    []
  );
  return (
    <ToastContext.Provider value={push}>
      {children}
      <div className="toast-wrap">
        {toasts.map((toast) => (
          <div key={toast.id} className={`toast ${toast.kind}`}>
            {toast.text}
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}

/**
 * 功能：取 toast 推送函数。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
export function useToast(): (text: string, kind?: "ok" | "err") => void {
  return useContext(ToastContext);
}

/**
 * 功能：把任意输出值收窄为 ArtifactRef（带 id + mime），否则返回 null。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
export function asArtifact(value: unknown): ArtifactRef | null {
  if (value && typeof value === "object" && typeof (value as ArtifactRef).id === "string" && typeof (value as ArtifactRef).mime === "string") {
    return value as ArtifactRef;
  }
  return null;
}

/**
 * 功能：媒体产物预览：图片/视频/音频走内容端点，其余显示名称与操作。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
export function MediaPreview({ refValue }: { refValue: ArtifactRef }) {
  const url = api.artifactUrl(refValue.id);
  if (refValue.mime.startsWith("image/")) {
    return <img src={url} alt={refValue.name ?? "image"} loading="lazy" />;
  }
  if (refValue.mime.startsWith("video/")) {
    return <video src={url} controls preload="metadata" />;
  }
  if (refValue.mime.startsWith("audio/")) {
    return <audio src={url} controls preload="metadata" style={{ width: "100%" }} />;
  }
  return (
    <a href={url} target="_blank" rel="noreferrer" className="btn sm">
      打开 {refValue.name ?? refValue.id.slice(0, 10)}
    </a>
  );
}

/**
 * 功能：按端口 spec 渲染内联参数控件：text/textarea/number/slider/select/boolean/json/secret。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
export function WidgetInput({
  spec,
  value,
  disabled,
  onChange
}: {
  spec: PortSpec;
  value: unknown;
  disabled?: boolean;
  onChange: (next: unknown) => void;
}) {
  const widget = spec.widget ?? { kind: "text" as const };
  const placeholder = widget.placeholder ?? spec.description ?? spec.name;
  if (widget.kind === "boolean") {
    return (
      <input type="checkbox" checked={value === undefined ? Boolean(spec.default) : Boolean(value)} onChange={(event) => onChange(event.target.checked)} />
    );
  }
  if (widget.kind === "select") {
    const current = value === undefined ? String(spec.default ?? "") : String(value);
    return (
      <select className="select" value={current} onChange={(event) => onChange(event.target.value)} disabled={disabled}>
        {(widget.options ?? []).map((option) => (
          <option key={option} value={option}>
            {option}
          </option>
        ))}
      </select>
    );
  }
  if (widget.kind === "number" || widget.kind === "slider") {
    return (
      <input
        className="input"
        type="number"
        min={widget.min}
        max={widget.max}
        step={widget.step ?? 1}
        value={value === undefined ? String(spec.default ?? "") : String(value)}
        placeholder={placeholder}
        onChange={(event) => onChange(event.target.value === "" ? undefined : Number(event.target.value))}
        disabled={disabled}
      />
    );
  }
  if (widget.kind === "json" && spec.name === "images") {
    return <ReferenceImagesInput value={value} onChange={onChange} />;
  }
  if (widget.kind === "textarea" || widget.kind === "json") {
    const display = value === undefined ? "" : typeof value === "string" ? value : JSON.stringify(value, null, 2);
    return (
      <textarea
        className="textarea"
        rows={widget.kind === "json" ? 4 : 2}
        value={display}
        placeholder={placeholder}
        onChange={(event) => {
          if (widget.kind === "json") {
            try {
              onChange(event.target.value.trim() ? JSON.parse(event.target.value) : undefined);
            } catch {
              onChange(event.target.value);
            }
          } else {
            onChange(event.target.value);
          }
        }}
        disabled={disabled}
      />
    );
  }
  return (
    <input
      className="input"
      type={widget.kind === "secret" ? "password" : "text"}
      value={value === undefined ? "" : String(value)}
      placeholder={placeholder}
      onChange={(event) => onChange(event.target.value === "" ? undefined : event.target.value)}
      disabled={disabled}
    />
  );
}

/**
 * 功能：参考图上传控件：把选中的图片上传到 /api/uploads 并追加为 ArtifactRef 数组（可逐张移除），供 core.input.brief.images 使用。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
function ReferenceImagesInput({ value, onChange }: { value: unknown; onChange: (next: unknown) => void }) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const refs = Array.isArray(value) ? (value.filter((item) => item && typeof item === "object" && typeof (item as ArtifactRef).id === "string") as ArtifactRef[]) : [];

  const upload = async (files: FileList | null): Promise<void> => {
    if (!files || files.length === 0) {
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const added: ArtifactRef[] = [];
      for (const file of Array.from(files)) {
        added.push(await api.upload(file));
      }
      onChange([...refs, ...added]);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
      if (inputRef.current) {
        inputRef.current.value = "";
      }
    }
  };

  return (
    <div className="ref-images">
      <div className="row wrap" style={{ gap: 6 }}>
        {refs.map((ref, index) => (
          <div key={`${ref.id}-${index}`} className="ref-thumb" title={ref.name ?? ref.id.slice(0, 10)}>
            <img src={api.artifactUrl(ref.id)} alt={ref.name ?? ""} />
            <button type="button" className="ref-remove" onClick={() => onChange(refs.filter((_, i) => i !== index))} title="移除">
              ×
            </button>
          </div>
        ))}
        <button type="button" className="btn sm" disabled={busy} onClick={() => inputRef.current?.click()}>
          {busy ? "上传中…" : refs.length > 0 ? "继续添加参考图" : "添加参考图"}
        </button>
        <input ref={inputRef} type="file" accept="image/png,image/jpeg,image/webp" multiple hidden onChange={(event) => void upload(event.target.files)} />
      </div>
      {error && <div className="error-line">{error}</div>}
    </div>
  );
}

/**
 * 功能：相对时间格式（xx 秒前 / 分钟前 / 日期）。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
export function timeAgo(iso: string | null | undefined): string {
  if (!iso) {
    return "";
  }
  const diff = Date.now() - new Date(iso).getTime();
  if (diff < 60_000) {
    return `${Math.max(0, Math.round(diff / 1000))} 秒前`;
  }
  if (diff < 3_600_000) {
    return `${Math.round(diff / 60_000)} 分钟前`;
  }
  if (diff < 86_400_000) {
    return `${Math.round(diff / 3_600_000)} 小时前`;
  }
  return new Date(iso).toLocaleString();
}
