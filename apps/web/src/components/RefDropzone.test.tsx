/**
 * @file RefDropzone.test.tsx
 * @author zhangbaohong
 * @date 2026-11-03
 * @description 参考图区的渲染测试：选图缩略图与单张移除、上传进度的无障碍数值、上传中「取消」与中断后「放弃已传」两个分支。
 * 拆出这个组件之后它才第一次可以被渲染测试覆盖——此前这段 DOM 埋在 1000 行组件里，只能靠人手点。
 * @see https://github.com/1241751430/AIVideo.git
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import RefDropzone, { type RefDropzoneProps } from "./RefDropzone";
import { REF_HINT, type RefPick } from "../create/createUpload";

afterEach(cleanup);

/**
 * @author zhangbaohong  @date 2026-11-03  @see https://github.com/1241751430/AIVideo.git
 * 功能：造一张参考图待选项；预览 URL 只是字符串，测试里不需要真的 object URL。
 * @param name 文件名
 */
function pick(name: string): RefPick {
  return { name, file: new File([new Uint8Array(0)], name, { type: "image/png" }), previewUrl: `blob:${name}` };
}

/**
 * @author zhangbaohong  @date 2026-11-03  @see https://github.com/1241751430/AIVideo.git
 * 功能：把默认入参铺满，测试只覆盖关心的那几个。
 * @param overrides 需要覆盖的字段
 */
function props(overrides: Partial<RefDropzoneProps> = {}): RefDropzoneProps {
  return {
    picks: [],
    phase: "idle",
    progress: null,
    busy: false,
    dragOver: false,
    onDragOverChange: vi.fn(),
    onFiles: vi.fn(),
    onRemove: vi.fn(),
    onCancelUpload: vi.fn(),
    onDiscardPending: vi.fn(),
    ...overrides
  };
}

describe("RefDropzone", () => {
  it("没选图时只显示提示文案，不渲染缩略图区", () => {
    const { container } = render(<RefDropzone {...props()} />);
    expect(screen.getByText(REF_HINT)).toBeTruthy();
    expect(container.querySelector(".ref-picks")).toBeNull();
  });

  it("有选图时逐张渲染缩略图，点移除回传下标", () => {
    const onRemove = vi.fn();
    const { container } = render(<RefDropzone {...props({ picks: [pick("a.png"), pick("b.png")], onRemove })} />);
    expect(container.querySelectorAll(".ref-pick")).toHaveLength(2);
    expect(screen.getByAltText("b.png")).toBeTruthy();
    fireEvent.click(screen.getByLabelText("移除 b.png"));
    expect(onRemove).toHaveBeenCalledWith(1);
  });

  it("上传中显示进度与字节数，并给出「取消上传」", () => {
    const onCancelUpload = vi.fn();
    render(
      <RefDropzone
        {...props({
          phase: "uploading",
          progress: { done: 1, total: 3, loadedBytes: 1_048_576, totalBytes: 3_145_728 },
          onCancelUpload
        })}
      />
    );
    expect(screen.getByText(/上传参考图 1\/3 张/)).toBeTruthy();
    expect(screen.getByText(/1\.0 \/ 3\.0 MB/)).toBeTruthy();
    expect(screen.getByRole("progressbar", { name: "参考图上传进度" }).getAttribute("aria-valuenow")).toBe("1048576");
    fireEvent.click(screen.getByText("取消上传"));
    expect(onCancelUpload).toHaveBeenCalledTimes(1);
  });

  it("上传中断后改给「放弃已传」，因为这时已经没有在途字节可取消了", () => {
    const onDiscardPending = vi.fn();
    render(
      <RefDropzone
        {...props({
          phase: "idle",
          progress: { done: 2, total: 3, loadedBytes: 2_097_152, totalBytes: 3_145_728 },
          onDiscardPending
        })}
      />
    );
    expect(screen.getByText(/已中断 2\/3 张/)).toBeTruthy();
    expect(screen.queryByText("取消上传")).toBeNull();
    fireEvent.click(screen.getByText("放弃已传"));
    expect(onDiscardPending).toHaveBeenCalledTimes(1);
  });

  it("进度为空时不渲染进度条", () => {
    render(<RefDropzone {...props({ phase: "uploading" })} />);
    expect(screen.queryByRole("progressbar")).toBeNull();
  });

  it("busy 时拖入文件不触发选图", () => {
    const onFiles = vi.fn();
    const { container } = render(<RefDropzone {...props({ busy: true, onFiles })} />);
    const zone = container.querySelector(".ref-dropzone") as HTMLElement;
    fireEvent.drop(zone, { dataTransfer: { files: [new File([new Uint8Array(0)], "a.png", { type: "image/png" })] } });
    expect(onFiles).not.toHaveBeenCalled();
  });

  it("空闲时拖入文件把列表交给父组件", () => {
    const onFiles = vi.fn();
    const { container } = render(<RefDropzone {...props({ onFiles })} />);
    const zone = container.querySelector(".ref-dropzone") as HTMLElement;
    fireEvent.drop(zone, { dataTransfer: { files: [new File([new Uint8Array(0)], "a.png", { type: "image/png" })] } });
    expect(onFiles).toHaveBeenCalledTimes(1);
    expect((onFiles.mock.calls[0]?.[0] as File[])[0]?.name).toBe("a.png");
  });
});