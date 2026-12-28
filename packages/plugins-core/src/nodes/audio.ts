/**
 * @file audio.ts
 * @author zhangbaohong
 * @date 2026-12-28
 * @description 内置声音节点：逐镜配音（多角色音色、台词逐字）、时间轴对齐（按实测/估算时长重算镜头时长）、字幕构建。
 * @see https://github.com/1241751430/AIVideo.git
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { ArtifactRef, NodeContext } from "@aivideo/graph";
import { defineNode, type NodeModule } from "@aivideo/node-sdk";
import {
  NARRATION_GAP_MS,
  buildCaptions,
  concatNarrationSegments,
  speechSegmentsFor,
  toSrt
} from "@aivideo/core";
import { providersFor, readArtifactJson, storeFile } from "../runtime.js";
import { estimateSpeechSeconds, type ShotAssetMap, type ShotLike, type StoryboardLike } from "./media.js";

const execFileAsync = promisify(execFile);

/**
 * 功能：用 ffprobe 读取音频文件时长（秒）；ffprobe 不可用或失败时返回 null。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
export async function probeAudioSeconds(path: string): Promise<number | null> {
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

/**
 * 功能：判断一个镜头是否需要配音（有台词或旁白，且不在 reference_image 原生音频路径下）。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
function spokenTextFor(shot: ShotLike): string {
  const lines = (shot.lines ?? []).map((line) => line.text).filter((text) => text.trim().length > 0);
  const parts = [...lines, shot.narration].filter((text) => text && text.trim().length > 0);
  return parts.join(" ");
}

export const audioTtsNode = defineNode({
  type: "core.audio.tts",
  title: "逐镜配音",
  category: "声音",
  version: "1.0.0",
  description: "为每个镜头合成旁白/对白（按角色解析音色，多段按行拼接）；未配置语音 provider 时输出空映射（渲染走静音）。",
  inputs: [
    { name: "storyboard", type: "storyboard", required: true },
    { name: "script", type: "script" }
  ],
  outputs: [
    { name: "audio", type: "json" },
    { name: "storyboard", type: "storyboard" }
  ],
  flags: { remote: true },
  async execute({ inputs, context }) {
    const storyboard = await readArtifactJson<StoryboardLike>(context, inputs.storyboard);
    const script = inputs.script ? await readArtifactJson<{ roles?: Array<{ id: string; name: string; voice?: string; appearance?: string }> }>(context, inputs.script) : undefined;
    const provider = providersFor(context.profile).speech;
    const map: ShotAssetMap = {};
    if (!provider) {
      context.log("未配置语音合成模型：跳过配音（成片将使用静音轨）");
      return { audio: map, storyboard };
    }
    let index = 0;
    for (const shot of storyboard.shots) {
      context.signal.throwIfAborted();
      index += 1;
      context.progress(index / Math.max(1, storyboard.shots.length));
      const segments = speechSegmentsFor(shot, script?.roles);
      if (segments.length === 0 || segments.every((segment) => !segment.text.trim())) {
        continue;
      }
      const shotDir = join(context.workDir, "shots", shot.id);
      mkdirSync(shotDir, { recursive: true });
      try {
        if (segments.length === 1) {
          const outputPath = join(shotDir, `${shot.id}.wav`);
          await provider.synthesizeSpeech({
            text: segments[0]!.text,
            outputPath,
            ...(segments[0]!.voice ? { voice: segments[0]!.voice } : {})
          });
          map[shot.id] = await storeFile(context, outputPath, {
            kind: "audio",
            name: `${shot.id}.wav`,
            meta: { shotId: shot.id },
            provenance: { kind: "ai_generated", provider: provider.id }
          });
        } else {
          const written: Array<{ path: string }> = [];
          for (let i = 0; i < segments.length; i += 1) {
            const segment = segments[i]!;
            const segmentPath = join(shotDir, `seg-${i}.wav`);
            await provider.synthesizeSpeech({
              text: segment.text,
              outputPath: segmentPath,
              ...(segment.voice ? { voice: segment.voice } : {})
            });
            written.push({ path: segmentPath });
          }
          const stitched = join(shotDir, `${shot.id}.wav`);
          await concatNarrationSegments({
            projectDir: context.workDir,
            shotId: shot.id,
            segments: written,
            outputPath: stitched,
            gapMs: NARRATION_GAP_MS
          });
          map[shot.id] = await storeFile(context, stitched, {
            kind: "audio",
            name: `${shot.id}.wav`,
            meta: { shotId: shot.id },
            provenance: { kind: "ai_generated", provider: provider.id }
          });
        }
        if (provider.isRemote) {
          context.reportUsage?.({ provider: provider.id, unit: "call", amount: 1 });
        }
        context.log(`镜头 ${shot.id} 配音完成`);
      } catch (error) {
        context.log(`镜头 ${shot.id} 配音失败（该镜静音）：${(error as Error).message}`);
      }
    }
    return { audio: map, storyboard };
  }
});

export const timelineAlignNode = defineNode({
  type: "core.timeline.align",
  title: "时间轴对齐",
  category: "声音",
  version: "1.0.0",
  description: "按每镜配音的实测时长（ffprobe 可用时）或文本估算时长重算镜头时长，避免 TTS 被镜头时长截断、字幕与语音错位。",
  inputs: [
    { name: "storyboard", type: "storyboard", required: true },
    { name: "audio", type: "json" },
    { name: "captions", type: "captions" }
  ],
  outputs: [
    { name: "storyboard", type: "storyboard" },
    { name: "captions", type: "captions" }
  ],
  async execute({ inputs, context }) {
    const storyboard = await readArtifactJson<StoryboardLike>(context, inputs.storyboard);
    const audio = (inputs.audio ?? {}) as ShotAssetMap;
    const alignedShots: ShotLike[] = [];
    for (const shot of storyboard.shots) {
      const ref = audio[shot.id];
      let speechSeconds: number | null = null;
      if (ref && context.artifacts) {
        const local = await context.artifacts.materialize(ref, join(context.workDir, "probe"));
        speechSeconds = await probeAudioSeconds(local);
      }
      if (speechSeconds === null) {
        speechSeconds = estimateSpeechSeconds(spokenTextFor(shot));
      }
      const minDuration = Math.max(1, Math.round((speechSeconds + 0.4) * 10) / 10);
      const durationSeconds = Math.max(shot.durationSeconds, minDuration);
      if (durationSeconds !== shot.durationSeconds) {
        context.log(`镜头 ${shot.id} 时长 ${shot.durationSeconds}s → ${durationSeconds}s（语音约 ${speechSeconds.toFixed(1)}s）`);
      }
      alignedShots.push({ ...shot, durationSeconds });
    }
    const aligned: StoryboardLike = {
      ...storyboard,
      durationSeconds: Math.round(alignedShots.reduce((sum, shot) => sum + shot.durationSeconds, 0) * 10) / 10,
      shots: alignedShots
    };
    const captions = buildCaptions(aligned as never);
    return { storyboard: aligned, captions };
  }
});

export const captionsBuildNode = defineNode({
  type: "core.captions.build",
  title: "构建字幕",
  category: "声音",
  version: "1.0.0",
  description: "按分镜时长累加生成字幕时间轴并写出 SRT 文件。",
  inputs: [{ name: "storyboard", type: "storyboard", required: true }],
  outputs: [
    { name: "captions", type: "captions" },
    { name: "srt", type: "text" }
  ],
  async execute({ inputs, context }) {
    const storyboard = await readArtifactJson<StoryboardLike>(context, inputs.storyboard);
    const captions = buildCaptions(storyboard as never);
    const srt = toSrt(captions);
    const srtPath = join(context.workDir, "captions.srt");
    writeFileSync(srtPath, srt, "utf8");
    let srtRef: ArtifactRef | null = null;
    if (context.artifacts) {
      srtRef = await storeFile(context, srtPath, { kind: "text", name: "captions.srt", mime: "text/plain" });
    }
    return { captions, srt: srtRef ?? srt };
  }
});

export const audioNodes: NodeModule[] = [audioTtsNode, timelineAlignNode, captionsBuildNode];
