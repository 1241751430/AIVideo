/**
 * @file createUpload.test.ts
 * @author zhangbaohong
 * @date 2026-11-03
 * @description 创建卡片本地选材规则的单测：参考图的类型/体积/名额过滤、续传前缀比对、选曲的扩展名兜底、进度文案格式化。
 * 这些判断都在「文件还没发出去」的那一侧，判错的代价是用户白等一轮网络往返——
 * 所以宁可在这里把边界钉死（名额刚好用完、超一张、MIME 缺失走扩展名），也不靠人手点界面复验。
 * @see https://github.com/1241751430/AIVideo.git
 */
import { describe, expect, it } from "vitest";
import {
  MAX_BGM_SIZE,
  MAX_REF_BYTES,
  MAX_REFS,
  checkBgmFile,
  fileSignature,
  filterRefFiles,
  formatDuration,
  formatMb,
  pickSignature,
  resumePrefixLength
} from "./createUpload";

/**
 * @author zhangbaohong  @date 2026-11-03  @see https://github.com/1241751430/AIVideo.git
 * 功能：造一个假文件；只关心 type/size/lastModified，字节数用 sized 单独覆盖，不写真实内容。
 * @param name 文件名
 * @param type MIME
 * @param lastModified 修改时间（毫秒）
 */
function fakeFile(name: string, type: string, lastModified = 1_760_000_000_000): File {
  return new File([new Uint8Array(0)], name, { type, lastModified });
}
/* File 的 size 来自 Blob 内容，构造时给空数组会得到 0；这里用 defineProperty 覆盖成需要的数字。 */
/**
 * @author zhangbaohong  @date 2026-11-03  @see https://github.com/1241751430/AIVideo.git
 * 功能：把假文件的 size 改成指定字节数（jsdom 的 File 只读，得绕一下）。
 * @param file 假文件
 * @param bytes 目标字节数
 * @returns 同一个文件对象
 */
function sized(file: File, bytes: number): File {
  Object.defineProperty(file, "size", { value: bytes, configurable: true });
  return file;
}

describe("fileSignature / pickSignature", () => {
  it("同名同大小但修改时间不同视为不同文件", () => {
    const a = sized(fakeFile("a.png", "image/png", 1000), 100);
    const b = sized(fakeFile("a.png", "image/png", 2000), 100);
    expect(fileSignature(a)).not.toBe(fileSignature(b));
  });

  it("指纹由名称、大小、修改时间三段拼成", () => {
    const pick = { name: "a.png", file: sized(fakeFile("a.png", "image/png", 1_700_000_000_000), 2048), previewUrl: "blob:x" };
    expect(pickSignature(pick)).toBe("a.png:2048:1700000000000");
  });
});

describe("resumePrefixLength", () => {
  it("旧指纹是当前前缀时可续，返回旧长度", () => {
    expect(resumePrefixLength(["a", "b"], ["a", "b", "c"])).toBe(2);
  });

  it("前缀失配（中间删了一张）就不能续", () => {
    expect(resumePrefixLength(["a", "b"], ["a", "c"])).toBe(0);
  });

  it("当前选图比旧会话少时不能续", () => {
    expect(resumePrefixLength(["a", "b", "c"], ["a", "b"])).toBe(0);
  });

  it("旧会话为空视为没有断点", () => {
    expect(resumePrefixLength([], ["a"])).toBe(0);
  });

  it("完全一致时整体可复用", () => {
    expect(resumePrefixLength(["a", "b"], ["a", "b"])).toBe(2);
  });
});

describe("filterRefFiles", () => {
  it("按类型与大小逐个筛，收下的保持原顺序", () => {
    const png = sized(fakeFile("ok.png", "image/png"), 1024);
    const gif = sized(fakeFile("bad.gif", "image/gif"), 1024);
    const huge = sized(fakeFile("huge.webp", "image/webp"), MAX_REF_BYTES + 1);
    const result = filterRefFiles([png, gif, huge], 0);
    expect(result.accepted).toEqual([png]);
    expect(result.rejected).toEqual([
      { name: "bad.gif", reason: "type" },
      { name: "huge.webp", reason: "size" }
    ]);
    expect(result.overflow).toBe(0);
  });

  it("名额只剩 2 个时只收前 2 个，其余算溢出而不是报格式错", () => {
    const files = [0, 1, 2, 3].map((index) => sized(fakeFile(`${index}.png`, "image/png"), 10));
    const result = filterRefFiles(files, MAX_REFS - 2);
    expect(result.accepted).toHaveLength(2);
    // 溢出那两张根本不会进会话，没必要再报一次「格式不对」。
    expect(result.rejected).toEqual([]);
    expect(result.overflow).toBe(2);
  });

  it("名额已满时整批溢出、一张都不收", () => {
    const result = filterRefFiles([sized(fakeFile("a.png", "image/png"), 10)], MAX_REFS);
    expect(result.accepted).toEqual([]);
    expect(result.overflow).toBe(1);
  });

  it("刚好等于上限的文件可以收（判据是 > 不是 >=）", () => {
    const exact = sized(fakeFile("edge.png", "image/png"), MAX_REF_BYTES);
    expect(filterRefFiles([exact], 0).accepted).toEqual([exact]);
  });
});

describe("checkBgmFile", () => {
  it("常见音频 MIME 直接放行", () => {
    expect(checkBgmFile(sized(fakeFile("a.mp3", "audio/mpeg"), 1024))).toBeNull();
  });

  it("MIME 不标准但扩展名是音频时仍放行", () => {
    // macOS 上 m4a 常被报成空字符串，这里靠扩展名兜底；真正的判据在服务端文件头。
    expect(checkBgmFile(sized(fakeFile("曲.m4a", ""), 1024))).toBeNull();
    expect(checkBgmFile(sized(fakeFile("曲.OGG", "application/octet-stream"), 1024))).toBeNull();
  });

  it("既非音频 MIME 也非音频扩展名时拒收", () => {
    expect(checkBgmFile(sized(fakeFile("a.txt", "text/plain"), 10))).toBe("type");
  });

  it("体积超限优先报 size（类型已对的情况下）", () => {
    expect(checkBgmFile(sized(fakeFile("a.mp3", "audio/mpeg"), MAX_BGM_SIZE + 1))).toBe("size");
  });
});

describe("formatMb / formatDuration", () => {
  it("MB 保留一位小数", () => {
    expect(formatMb(0)).toBe("0.0");
    expect(formatMb(1_048_576)).toBe("1.0");
    expect(formatMb(13_000_000)).toBe("12.4");
  });

  it("时长折成 m:ss 并补零", () => {
    expect(formatDuration(0)).toBeNull();
    expect(formatDuration(65)).toBe("1:05");
    expect(formatDuration(7.4)).toBe("0:07");
  });

  it("探测不到时长时返回 null，让界面整段不渲染而不是显示编出来的数字", () => {
    expect(formatDuration(null)).toBeNull();
    expect(formatDuration(Number.NaN)).toBeNull();
    expect(formatDuration(-3)).toBeNull();
  });
});