/**
 * @file createUpload.ts
 * @author zhangbaohong
 * @date 2026-11-03
 * @description 创建卡片的本地选材规则：参考图与背景音乐的预校验、续传前缀比对、进度与时长文案。
 * 这些函数只做「能不能收下这批文件」「旧会话还能不能接着传」这类纯判断，不碰网络也不碰 React——
 * 从 CreateCard.tsx 抽出后既能让组件只留状态与交互，也终于可以被单测覆盖（此前这段逻辑只能靠人点界面验证）。
 * @see https://github.com/1241751430/AIVideo.git
 */
import { MAX_BGM_BYTES, MAX_INPUT_IMAGE_BYTES, MAX_INPUT_IMAGES } from "@aivideo/shared";

/**
 * 选图阶段的快速预校验上限：直接引 @aivideo/shared 的常量，与服务端落盘校验、core 的生成前校验同源，
 * 不再在前端抄一份数字（抄一份的下场是某天上限调了、前端还在按老数字放行或误拦）。
 */
export const MAX_REFS = MAX_INPUT_IMAGES;

/** 单张参考图的字节上限（与 shared 同源）。 */
export const MAX_REF_BYTES = MAX_INPUT_IMAGE_BYTES;

/** 参考图可接受的 MIME：服务端还会按文件头复核，这里只拦「明显不是图片」的。 */
export const REF_IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp"] as const;

/** 上传区的说明文案：数字直接由常量拼出来，改上限时文案不会忘记同步。 */
export const REF_HINT = `参考图（可选）：点击或拖入 png/jpeg/webp，单张 ≤${MAX_REF_BYTES / (1024 * 1024)}MB、最多 ${MAX_REFS} 张`;

/** 背景音乐上限：与 PUT /api/uploads/:id/bgm 的服务端限流同源。 */
export const MAX_BGM_SIZE = MAX_BGM_BYTES;

/** 选曲可接受的 MIME：服务端最终以文件头魔数判定，这里只做「明显不是音频」的前置拦截。 */
export const BGM_TYPES = [
  "audio/mpeg",
  "audio/mp3",
  "audio/wav",
  "audio/x-wav",
  "audio/aac",
  "audio/mp4",
  "audio/x-m4a",
  "audio/ogg"
];

/** 选曲可接受的扩展名：某些系统给 m4a/ogg 的 MIME 并不标准，MIME 对不上时按扩展名兜底。 */
const BGM_EXTENSION_PATTERN = /\.(mp3|wav|aac|m4a|ogg)$/i;

/**
 * 选曲提示：只说当前真做得到的事。没选曲子时，流水线会按脚本的 bgmStyle 去本地素材库找，
 * 找到就配上、找不到就明说「本片无 BGM」——不会编一首出来，所以这里不能承诺「不选也会有音乐」。
 */
export const BGM_HINT = `背景音乐（可选）：mp3/wav/aac/m4a/ogg，单首 ≤${MAX_BGM_SIZE / (1024 * 1024)}MB；不选则按脚本 BGM 风格从本地曲库匹配`;

/** 参考图待选项：保留原始 File 用于分片上传，缩略预览走 object URL（不进内存里的 base64 大字符串）。 */
export interface RefPick {
  name: string;
  file: File;
  previewUrl: string;
}

/** 上传失败后保留的会话：主按钮据此变成「继续上传」，从服务端已落定的那张之后接着传。 */
export interface PendingUpload {
  uploadId: string;
  /** 逐张指纹（有序）：前缀一致就说明已传的那几张序号没变，能直接续传；删、换、调序都会让前缀失配。 */
  signatures: string[];
  /** 上次中断时服务端已落定的张数，仅用于文案；真值每次都以 GET 会话为准。 */
  done: number;
  /** 建会话时服务端给的上限：续传时不必再问一遍（会话本身记着它当时的上限）。 */
  maxImages: number;
  maxBytes: number;
}

/** 单个文件被拒的原因：留给调用方决定怎么提示（toast 还是行内错误）。 */
export type RejectReason = "type" | "size";

/** 一批文件里收下的与拒掉的。 */
export interface RefFilterResult {
  /** 收下的文件（不含 object URL，URL 由调用方创建，避免纯函数里产生需要回收的副作用）。 */
  accepted: File[];
  /** 逐个被拒的文件及原因。 */
  rejected: Array<{ name: string; reason: RejectReason }>;
  /** 因数量上限被直接丢掉的文件数。 */
  overflow: number;
}

/**
 * @author zhangbaohong  @date 2026-11-03  @see https://github.com/1241751430/AIVideo.git
 * 功能：单张参考图的指纹：名称 + 字节数 + 修改时间，足以分辨「同一张」与「换了一张同名的」。
 * @param file 浏览器 File 对象
 * @returns 指纹字符串
 */
export function fileSignature(file: File): string {
  return `${file.name}:${file.size}:${file.lastModified}`;
}

/**
 * @author zhangbaohong  @date 2026-11-03  @see https://github.com/1241751430/AIVideo.git
 * 功能：单张参考图的指纹（取 RefPick 里的 File）。
 * @param pick 参考图待选项
 * @returns 指纹字符串
 */
export function pickSignature(pick: RefPick): string {
  return fileSignature(pick.file);
}

/**
 * @author zhangbaohong  @date 2026-11-03  @see https://github.com/1241751430/AIVideo.git
 * 功能：判断旧会话还能不能续：旧的逐张指纹必须是当前选图的**前缀**。
 * 服务端按序号落盘，只有「前面几张没动过」才能把旧序号当断点用；中间删一张会让后面全体错位，只能重新开。
 * @param previous 旧会话的逐张指纹
 * @param current 当前选图的逐张指纹
 * @returns 可续时返回可复用的张数，否则返回 0
 */
export function resumePrefixLength(previous: string[], current: string[]): number {
  if (previous.length === 0 || previous.length > current.length) {
    return 0;
  }
  for (const [index, signature] of previous.entries()) {
    if (current[index] !== signature) {
      return 0;
    }
  }
  return previous.length;
}

/**
 * @author zhangbaohong  @date 2026-11-03  @see https://github.com/1241751430/AIVideo.git
 * 功能：按上限筛一遍用户新选的文件：先按剩余名额截断，再逐张验类型与大小。
 * 顺序是刻意的——超出名额的文件根本不会进会话，没必要再为它们报一次「格式不对」。
 * @param files 用户本次选中的文件
 * @param existingCount 列表里已有的张数
 * @param maxImages 数量上限（缺省取 shared 常量）
 * @param maxBytes 单张字节上限（缺省取 shared 常量）
 * @returns 收下的文件、被拒明细与溢出数量
 */
export function filterRefFiles(
  files: File[],
  existingCount: number,
  maxImages: number = MAX_REFS,
  maxBytes: number = MAX_REF_BYTES
): RefFilterResult {
  const remaining = Math.max(0, maxImages - existingCount);
  const accepted: File[] = [];
  const rejected: Array<{ name: string; reason: RejectReason }> = [];
  for (const file of files.slice(0, remaining)) {
    if (!(REF_IMAGE_TYPES as readonly string[]).includes(file.type)) {
      rejected.push({ name: file.name, reason: "type" });
      continue;
    }
    if (file.size > maxBytes) {
      rejected.push({ name: file.name, reason: "size" });
      continue;
    }
    accepted.push(file);
  }
  return { accepted, rejected, overflow: Math.max(0, files.length - remaining) };
}

/**
 * @author zhangbaohong  @date 2026-11-03  @see https://github.com/1241751430/AIVideo.git
 * 功能：判断选中的曲子能不能上传：MIME 对不上时按扩展名兜底，体积超限直接拒。
 * 只做前置拦截，真正的判据在服务端（文件头魔数）——所以这里宁可放过不可错杀。
 * @param file 用户选中的音频文件
 * @param maxBytes 字节上限（缺省取 shared 常量）
 * @returns 可上传时返回 null，否则返回拒收原因
 */
export function checkBgmFile(file: File, maxBytes: number = MAX_BGM_SIZE): RejectReason | null {
  if (!BGM_TYPES.includes(file.type) && !BGM_EXTENSION_PATTERN.test(file.name)) {
    return "type";
  }
  if (file.size > maxBytes) {
    return "size";
  }
  return null;
}

/**
 * @author zhangbaohong  @date 2026-11-03  @see https://github.com/1241751430/AIVideo.git
 * 功能：把字节数折成一位小数的 MB 文案；上传进度写成「12.4 / 84.0 MB」比裸字节数好读一个量级。
 * @param bytes 字节数
 * @returns MB 文案
 */
export function formatMb(bytes: number): string {
  return (bytes / (1024 * 1024)).toFixed(1);
}

/**
 * @author zhangbaohong  @date 2026-11-03  @see https://github.com/1241751430/AIVideo.git
 * 功能：把秒数折成 m:ss 文案；null 表示服务端没能探测（本机没装 ffprobe），返回 null 让调用方整段不渲染。
 * @param seconds 时长秒数
 * @returns m:ss 文案或 null
 */
export function formatDuration(seconds: number | null): string | null {
  if (seconds === null || !Number.isFinite(seconds) || seconds <= 0) {
    return null;
  }
  const total = Math.round(seconds);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}