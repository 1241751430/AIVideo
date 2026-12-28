/**
 * @file probe.ts
 * @author zhangbaohong
 * @date 2026-12-28
 * @description 媒体探测小工具：用 ffprobe 读时长（节点与评审共用）。
 * @see https://github.com/1241751430/AIVideo.git
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/**
 * 功能：用 ffprobe 读取媒体文件时长（秒）；失败返回 null（不抛错）。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
export async function tryGetMediaDuration(path: string): Promise<number | null> {
  try {
    const { stdout } = await execFileAsync(
      "ffprobe",
      ["-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", path],
      { timeout: 20_000 }
    );
    const seconds = Number(stdout.trim());
    return Number.isFinite(seconds) && seconds > 0 ? seconds : null;
  } catch {
    return null;
  }
}
