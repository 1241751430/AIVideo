/**
 * @file RefDropzone.tsx
 * @author zhangbaohong
 * @date 2026-11-03
 * @description 创建卡片的参考图区：拖拽/点击选图、缩略图与单张移除、分片上传的字节级进度与「取消上传 / 放弃已传」。
 * 只负责把交互事件交给父组件，所有状态（选图、进度、断点会话）仍由 CreateCard 持有——
 * 拆出来是因为这 100 行 DOM 与创建流程的提交逻辑无关，混在一起时改任何一边都要先读懂另一半。
 * @see https://github.com/1241751430/AIVideo.git
 */
import { ImagePlus, X } from "lucide-react";
import type { UploadBatchProgress } from "../upload";
import { REF_HINT, formatMb, type RefPick } from "../create/createUpload";

/** RefDropzone 组件入参。 */
export interface RefDropzoneProps {
  picks: RefPick[];
  /** 提交阶段：上传中要给出「取消上传」，中断后要给出「放弃已传」。 */
  phase: "idle" | "uploading" | "creating";
  progress: UploadBatchProgress | null;
  busy: boolean;
  dragOver: boolean;
  onDragOverChange: (over: boolean) => void;
  onFiles: (files: File[]) => void;
  onRemove: (index: number) => void;
  onCancelUpload: () => void;
  onDiscardPending: () => void;
}

/**
 * @author zhangbaohong  @date 2026-11-03  @see https://github.com/1241751430/AIVideo.git
 * 功能：渲染参考图拖拽区与上传进度条。
 */
export default function RefDropzone({
  picks,
  phase,
  progress,
  busy,
  dragOver,
  onDragOverChange,
  onFiles,
  onRemove,
  onCancelUpload,
  onDiscardPending
}: RefDropzoneProps) {
  return (
    <div
      className={`ref-dropzone${dragOver ? " over" : ""}${busy ? " busy" : ""}`}
      onDragOver={(e) => {
        e.preventDefault();
        if (!busy) {
          onDragOverChange(true);
        }
      }}
      onDragLeave={() => onDragOverChange(false)}
      onDrop={(e) => {
        e.preventDefault();
        onDragOverChange(false);
        if (!busy) {
          onFiles(Array.from(e.dataTransfer.files));
        }
      }}
    >
      <label className="ref-drop-label">
        <input
          type="file"
          accept="image/png,image/jpeg,image/webp"
          multiple
          disabled={busy}
          onChange={(e) => {
            if (e.target.files) {
              onFiles(Array.from(e.target.files));
            }
            e.target.value = "";
          }}
        />
        <ImagePlus size={15} aria-hidden="true" />
        {REF_HINT}
      </label>
      {picks.length > 0 && (
        <div className="ref-picks">
          {picks.map((pick, index) => (
            <span className="ref-pick" key={`${pick.name}-${pick.previewUrl}`}>
              <img src={pick.previewUrl} alt={pick.name} />
              <button
                type="button"
                className="icon-btn ref-remove"
                aria-label={`移除 ${pick.name}`}
                disabled={busy}
                onClick={() => onRemove(index)}
              >
                <X size={11} />
              </button>
            </span>
          ))}
        </div>
      )}
      {progress && (phase === "uploading" || progress.done > 0) && (
        <div className="upload-meter">
          <div className="upload-meter-head">
            <span className="upload-meter-note">
              {phase === "uploading" ? "上传参考图" : "已中断"} {progress.done}/{progress.total} 张
              <span className="prog-num">
                {" "}
                · {formatMb(progress.loadedBytes)} / {formatMb(progress.totalBytes)} MB
              </span>
            </span>
            {phase === "uploading" ? (
              <button type="button" className="fchip" onClick={onCancelUpload}>
                取消上传
              </button>
            ) : (
              <button type="button" className="fchip" onClick={onDiscardPending}>
                放弃已传
              </button>
            )}
          </div>
          <div
            className="prog-track"
            role="progressbar"
            aria-label="参考图上传进度"
            aria-valuemin={0}
            aria-valuemax={progress.totalBytes}
            aria-valuenow={Math.min(progress.loadedBytes, progress.totalBytes)}
          >
            <div
              className={`prog-fill${phase === "uploading" ? " live" : ""}`}
              style={{
                width: `${progress.totalBytes > 0 ? Math.min(100, (progress.loadedBytes / progress.totalBytes) * 100) : 0}%`
              }}
            />
          </div>
        </div>
      )}
    </div>
  );
}