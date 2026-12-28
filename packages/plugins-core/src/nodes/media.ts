/**
 * @file media.ts
 * @author zhangbaohong
 * @date 2026-12-28
 * @description 内置素材节点：逐镜生图、逐镜生视频（支持原生音频/对白/参考图角色/首尾帧）、背景音乐选取。
 * @see https://github.com/1241751430/AIVideo.git
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { ArtifactRef, NodeContext } from "@aivideo/graph";
import { defineNode, type NodeModule } from "@aivideo/node-sdk";
import { appConfig, providersFor, readArtifactJson, storeFile } from "../runtime.js";
import type { BriefSeed } from "./script.js";

/** 分镜镜头（core 的 StoryboardShot 精简视图）。 */
export interface ShotLike {
  id: string;
  title: string;
  narration: string;
  caption: string;
  visualPrompt: string;
  shotType: string;
  durationSeconds: number;
  transition: string;
  assetSource: "reference_image" | "generated_image" | "title_card";
  inputImageIndex?: number;
  lines?: Array<{ speaker?: string; text: string; src: "user" | "generated" }>;
  voice?: string;
  provenance?: Record<string, unknown>;
}

export interface StoryboardLike {
  aspectRatio: string;
  durationSeconds: number;
  shots: ShotLike[];
}

/** 素材映射：shotId → 产物引用。 */
export type ShotAssetMap = Record<string, ArtifactRef>;

/**
 * 功能：计算生成媒体的宽高（与 core 的 ASPECT_SIZES 同口径）。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
export function sizeFor(aspectRatio: string): { width: number; height: number } {
  switch (aspectRatio) {
    case "16:9":
      return { width: 1920, height: 1080 };
    case "1:1":
      return { width: 1080, height: 1080 };
    case "4:5":
      return { width: 1080, height: 1350 };
    default:
      return { width: 1080, height: 1920 };
  }
}

/**
 * 功能：按 ASS「边界框」近似估算一句台词/旁白的朗读时长（秒）：中文约 4.5 字/秒，英文约 2.6 词/秒，另加停顿。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
export function estimateSpeechSeconds(text: string): number {
  if (!text || !text.trim()) {
    return 0;
  }
  const cjk = (text.match(/[\u3400-\u9fff\uf900-\ufaff]/g) ?? []).length;
  const words = (text.replace(/[\u3400-\u9fff\uf900-\ufaff]/g, " ").match(/[A-Za-z0-9']+/g) ?? []).length;
  const seconds = cjk / 4.5 + words / 2.6;
  return Math.max(0.8, Math.round(seconds * 10) / 10);
}

/**
 * 功能：判断镜头是否可生成（非 reference_image 绑定的镜头才生成；绑定参考图的镜头直接使用用户图）。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
function needsGeneration(shot: ShotLike, hasRemoteVisual: boolean): boolean {
  if (shot.assetSource === "reference_image") {
    return false;
  }
  return hasRemoteVisual;
}

/**
 * 功能：取一镜的参考图路径列表（用户参考图按 inputImageIndex 绑定；生成镜把全部用户图作为角色参考）。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
async function referencePathsFor(
  context: NodeContext,
  shot: ShotLike,
  shotIndex: number,
  refs: ArtifactRef[] | undefined,
  mode: "character" | "first_frame"
): Promise<string[]> {
  if (!refs || refs.length === 0 || !context.artifacts) {
    return [];
  }
  const dir = join(context.workDir, "refs");
  mkdirSync(dir, { recursive: true });
  if (shot.assetSource === "reference_image") {
    const index = shot.inputImageIndex ?? shotIndex;
    const ref = refs[index];
    if (!ref) {
      return [];
    }
    return [await context.artifacts.materialize(ref, dir)];
  }
  if (mode === "character") {
    const paths: string[] = [];
    for (const ref of refs.slice(0, 4)) {
      paths.push(await context.artifacts.materialize(ref, dir));
    }
    return paths;
  }
  return [];
}

export const imageGenerateNode = defineNode({
  type: "core.image.generate",
  title: "逐镜生成画面",
  category: "素材",
  version: "1.0.0",
  description: "按分镜逐镜调用图片模型生成静态场景图（支持参考图角色一致性）；未配置图片模型时直接透传（交给渲染回退标题卡）。",
  inputs: [
    { name: "storyboard", type: "storyboard", required: true },
    { name: "brief", type: "brief" }
  ],
  outputs: [
    { name: "images", type: "json" },
    { name: "storyboard", type: "storyboard" }
  ],
  flags: { remote: true },
  async execute({ inputs, context }) {
    const storyboard = await readArtifactJson<StoryboardLike>(context, inputs.storyboard);
    const brief = inputs.brief ? await readArtifactJson<BriefSeed>(context, inputs.brief) : undefined;
    const providers = providersFor(context.profile);
    const provider = providers.image;
    if (!provider || !provider.isRemote) {
      context.log("未配置远端图片模型：跳过图片生成（渲染将以标题卡占位）");
      return { images: {}, storyboard };
    }
    const size = sizeFor(storyboard.aspectRatio);
    const map: ShotAssetMap = {};
    let index = 0;
    for (const shot of storyboard.shots) {
      context.signal.throwIfAborted();
      index += 1;
      context.progress(index / Math.max(1, storyboard.shots.length));
      if (shot.assetSource === "reference_image") {
        continue;
      }
      const references = await referencePathsFor(context, shot, index - 1, brief?.imageRefs as ArtifactRef[] | undefined, "character");
      const outputPath = join(context.workDir, `${shot.id}.png`);
      try {
        await provider.generateImage({
          prompt: shot.visualPrompt,
          outputPath,
          width: size.width,
          height: size.height,
          aspectRatio: storyboard.aspectRatio,
          ...(references.length > 0 ? { referenceImages: references } : {})
        });
        const ref = await storeFile(context, outputPath, {
          kind: "image",
          name: `${shot.id}.png`,
          meta: { shotId: shot.id, width: size.width, height: size.height },
          provenance: { kind: "ai_generated", provider: provider.id, retrievedAt: new Date().toISOString() }
        });
        map[shot.id] = ref;
        context.reportUsage?.({ provider: provider.id, unit: "image", amount: 1 });
        context.log(`镜头 ${shot.id} 画面已生成`);
      } catch (error) {
        context.log(`镜头 ${shot.id} 画面生成失败（将回退标题卡）：${(error as Error).message}`);
      }
    }
    return { images: map, storyboard };
  }
});

export const videoGenerateNode = defineNode({
  type: "core.video.generate",
  title: "逐镜生成视频",
  category: "素材",
  version: "1.0.0",
  description: "按分镜逐镜调用视频模型生成动态片段。支持：原生音频/对白（模型支持时）、参考图角色一致性、首帧/尾帧，以及用已生成的场景图作首帧。",
  inputs: [
    { name: "storyboard", type: "storyboard", required: true },
    { name: "brief", type: "brief" },
    { name: "images", type: "json" }
  ],
  outputs: [
    { name: "videos", type: "json" },
    { name: "storyboard", type: "storyboard" }
  ],
  flags: { remote: false },
  async execute({ inputs, values, context }) {
    const storyboard = await readArtifactJson<StoryboardLike>(context, inputs.storyboard);
    const brief = inputs.brief ? await readArtifactJson<BriefSeed>(context, inputs.brief) : undefined;
    const images = (inputs.images ?? {}) as ShotAssetMap;
    const providers = providersFor(context.profile);
    const provider = providers.video;
    if (!provider || !provider.isRemote) {
      context.log("未配置远端视频模型：跳过视频生成");
      return { videos: {}, storyboard };
    }
    const useNativeAudio = values.nativeAudio !== false;
    const map: ShotAssetMap = {};
    let index = 0;
    for (const shot of storyboard.shots) {
      context.signal.throwIfAborted();
      index += 1;
      context.progress(index / Math.max(1, storyboard.shots.length));
      if (shot.assetSource === "reference_image") {
        continue;
      }
      const dialogue = (shot.lines ?? [])
        .map((line) => line.text)
        .filter((text) => text.trim().length > 0)
        .join(" ");
      const sceneImage = images[shot.id];
      const outputPath = join(context.workDir, `${shot.id}.mp4`);
      type VideoReq = Parameters<typeof provider.generateVideo>[0];
      const request: VideoReq = {
        prompt: shot.visualPrompt,
        durationSeconds: shot.durationSeconds,
        outputPath,
        aspectRatio: storyboard.aspectRatio,
        ...(dialogue ? { dialogue } : {})
      };
      if (provider.referenceImageMode === "reference_image") {
        const references = await referencePathsFor(context, shot, index - 1, brief?.imageRefs as ArtifactRef[] | undefined, "character");
        if (references.length > 0) {
          request.referenceImagePaths = references;
        } else if (sceneImage && context.artifacts) {
          request.referenceImagePaths = [await context.artifacts.materialize(sceneImage, join(context.workDir, "frames"))];
        }
      } else if (sceneImage && context.artifacts) {
        request.firstFramePath = await context.artifacts.materialize(sceneImage, join(context.workDir, "frames"));
      }
      if (useNativeAudio && dialogue) {
        // 只有支持原生音频的模型才请求带声；不支持时静默退回无声片段 + TTS。
        const providerConfig = appConfig().providers[provider.id];
        if (providerConfig?.nativeAudio) {
          request.audio = "native";
        }
      }
      try {
        await provider.generateVideo(request);
        const ref = await storeFile(context, outputPath, {
          kind: "video",
          name: `${shot.id}.mp4`,
          meta: {
            shotId: shot.id,
            durationSeconds: shot.durationSeconds,
            aspectRatio: storyboard.aspectRatio,
            ...(request.audio === "native" ? { nativeAudio: true } : {})
          },
          provenance: { kind: "ai_generated", provider: provider.id, retrievedAt: new Date().toISOString() }
        });
        map[shot.id] = ref;
        context.reportUsage?.({ provider: provider.id, unit: "second", amount: shot.durationSeconds });
        context.log(`镜头 ${shot.id} 视频已生成${request.audio === "native" ? "（含原生音频）" : ""}`);
      } catch (error) {
        context.log(`镜头 ${shot.id} 视频生成失败（将回退图片/标题卡）：${(error as Error).message}`);
      }
    }
    return { videos: map, storyboard };
  }
});

export const bgmPickNode = defineNode({
  type: "core.bgm.pick",
  title: "选择背景音乐",
  category: "声音",
  version: "1.0.0",
  description: "按 bgmStyle 取背景音乐：本地素材库 / 音乐 provider / 工作流上传；取不到则明示无 BGM（不静默编造）。",
  inputs: [
    { name: "bgmStyle", type: "any", required: true },
    { name: "durationSeconds", type: "any" },
    { name: "uploaded", type: "audio" }
  ],
  outputs: [{ name: "bgm", type: "audio" }],
  flags: { cache: true },
  async execute({ inputs, values, context }) {
    if (inputs.uploaded && typeof inputs.uploaded === "object") {
      return { bgm: inputs.uploaded };
    }
    const provider = providersFor(context.profile).music;
    // bgmStyle 既可连线自 script（对象，取 bgmStyle 字段）也可直接写字面值。
    const rawStyle = inputs.bgmStyle;
    const style =
      rawStyle && typeof rawStyle === "object"
        ? String((rawStyle as { bgmStyle?: unknown }).bgmStyle ?? "")
        : String(rawStyle ?? "");
    const rawDuration = inputs.durationSeconds;
    const durationSeconds =
      rawDuration && typeof rawDuration === "object"
        ? Number((rawDuration as { durationSeconds?: unknown }).durationSeconds) || 30
        : Number(rawDuration) || 30;
    if (!provider) {
      context.log("本片无 BGM（未配置音乐来源）");
      return { bgm: null };
    }
    const outputPath = join(context.workDir, "bgm.mp3");
    try {
      const result = await provider.synthesizeMusic({ prompt: style, outputPath, durationSeconds, style });
      if (!result) {
        context.log(`本片无 BGM（音乐提供者未匹配到风格「${style}」的曲目）`);
        return { bgm: null };
      }
      if (context.artifacts) {
        const ref = await storeFile(context, result.outputPath, {
          kind: "audio",
          name: "bgm" + result.outputPath.slice(result.outputPath.lastIndexOf(".")),
          provenance: { kind: provider.provenanceKind === "library" ? "library" : "ai_generated", provider: provider.id }
        });
        context.log(`已配置背景音乐（${provider.id}）`);
        return { bgm: ref };
      }
      return { bgm: null };
    } catch (error) {
      context.log(`BGM 获取失败（${provider.id}）：${(error as Error).message}；本片无 BGM`);
      return { bgm: null };
    }
  }
});

export const mediaNodes: NodeModule[] = [imageGenerateNode, videoGenerateNode, bgmPickNode];
