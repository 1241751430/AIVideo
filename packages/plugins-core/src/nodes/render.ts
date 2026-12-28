/**
 * @file render.ts
 * @author zhangbaohong
 * @date 2026-12-28
 * @description 内置渲染节点：把分镜、媒体、配音、字幕与 BGM 物化到临时项目目录，调用 workers/media/render.py 出片，产物写回 CAS。
 * @see https://github.com/1241751430/AIVideo.git
 */
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { ArtifactRef, NodeContext } from "@aivideo/graph";
import { defineNode, type NodeModule } from "@aivideo/node-sdk";
import { execFileAsync, toSrt, buildCaptions } from "@aivideo/core";
import { providersFor, repoRootFromCwd, storeFile } from "../runtime.js";
import { readArtifactJson } from "../runtime.js";
import { sizeFor, type ShotAssetMap, type ShotLike, type StoryboardLike } from "./media.js";

/** 渲染清单（与 render.py 的扁平清单契约一致）。 */
interface RenderShotEntry {
  shotId: string;
  title: string;
  durationSeconds: number;
  assetKind: "image" | "video" | "generated-card";
  assetPath?: string;
  audioPath?: string;
  overlayText: string;
  caption: string;
  visualPrompt: string;
  transition?: string;
  provenance?: Record<string, unknown>;
  nativeAudio?: boolean;
}

interface RenderManifestLike {
  aspectRatio: string;
  width: number;
  height: number;
  durationSeconds: number;
  bgmStyle: string;
  outputFile: string;
  captionsFile: string;
  shots: RenderShotEntry[];
}

/**
 * 功能：把产物物化到临时项目目录并返回其相对路径（相对 projectDir）。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
async function placeArtifact(
  context: NodeContext,
  projectDir: string,
  ref: ArtifactRef,
  relativePath: string
): Promise<string> {
  if (!context.artifacts) {
    throw new Error("运行上下文缺少 artifact store");
  }
  const targetDir = join(projectDir, relativePath.slice(0, relativePath.lastIndexOf("/")));
  mkdirSync(targetDir, { recursive: true });
  const local = await context.artifacts.materialize(ref, targetDir, relativePath.slice(relativePath.lastIndexOf("/") + 1));
  const target = join(projectDir, relativePath);
  if (resolve(local) !== resolve(target)) {
    copyFileSync(local, target);
  }
  return relativePath;
}

/**
 * 功能：从 CAS 产物收集单镜的素材、配音（按 shotId 映射），组装 render-manifest 并调用 render.py。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
export const renderVideoNode = defineNode({
  type: "core.render.video",
  title: "渲染成片",
  category: "后期",
  version: "1.0.0",
  description: "按分镜拼接视频/图片/标题卡，烧录字幕并混入 BGM（ffmpeg）。素材缺失的镜头回退标题卡，BGM 取不到则静音出片。",
  inputs: [
    { name: "storyboard", type: "storyboard", required: true },
    { name: "images", type: "json" },
    { name: "videos", type: "json" },
    { name: "audio", type: "json" },
    { name: "bgm", type: "audio" },
    { name: "bgmStyle", type: "any" }
  ],
  outputs: [
    { name: "video", type: "video" },
    { name: "manifest", type: "manifest" }
  ],
  flags: { remote: false },
  async execute({ inputs, context }) {
    const storyboard = await readArtifactJson<StoryboardLike>(context, inputs.storyboard);
    const images = (inputs.images ?? {}) as ShotAssetMap;
    const videos = (inputs.videos ?? {}) as ShotAssetMap;
    const audio = (inputs.audio ?? {}) as ShotAssetMap;
    const bgm = inputs.bgm && typeof inputs.bgm === "object" ? (inputs.bgm as ArtifactRef) : null;
    const projectDir = join(context.workDir, "project");
    mkdirSync(join(projectDir, "assets"), { recursive: true });
    mkdirSync(join(projectDir, "audio"), { recursive: true });
    mkdirSync(join(projectDir, "captions"), { recursive: true });
    mkdirSync(join(projectDir, "output"), { recursive: true });

    const size = sizeFor(storyboard.aspectRatio);
    const shots: RenderShotEntry[] = [];
    for (const shot of storyboard.shots as ShotLike[]) {
      context.signal.throwIfAborted();
      const entry: RenderShotEntry = {
        shotId: shot.id,
        title: shot.title,
        durationSeconds: shot.durationSeconds,
        assetKind: "generated-card",
        overlayText: shot.title,
        caption: shot.caption,
        visualPrompt: shot.visualPrompt,
        transition: shot.transition,
        ...(shot.provenance ? { provenance: shot.provenance } : {})
      };
      const videoRef = videos[shot.id];
      const imageRef = images[shot.id];
      if (videoRef) {
        entry.assetKind = "video";
        entry.assetPath = await placeArtifact(context, projectDir, videoRef, `assets/${shot.id}.mp4`);
        if (videoRef.meta?.nativeAudio) {
          entry.nativeAudio = true;
        }
      } else if (imageRef) {
        entry.assetKind = "image";
        entry.assetPath = await placeArtifact(context, projectDir, imageRef, `assets/${shot.id}.png`);
      }
      const audioRef = audio[shot.id];
      if (audioRef) {
        entry.audioPath = await placeArtifact(context, projectDir, audioRef, `audio/${shot.id}.wav`);
      }
      shots.push(entry);
    }

    const captions = buildCaptions(storyboard as never);
    writeFileSync(join(projectDir, "captions", "captions.srt"), toSrt(captions), "utf8");
    if (bgm && context.artifacts) {
      const ext = bgm.name?.slice(bgm.name.lastIndexOf(".")) || ".mp3";
      await placeArtifact(context, projectDir, bgm, `audio/bgm${ext}`);
    }

    const manifest: RenderManifestLike = {
      aspectRatio: storyboard.aspectRatio,
      width: size.width,
      height: size.height,
      durationSeconds: storyboard.durationSeconds,
      bgmStyle:
        inputs.bgmStyle && typeof inputs.bgmStyle === "object"
          ? String((inputs.bgmStyle as { bgmStyle?: unknown }).bgmStyle ?? "")
          : String(inputs.bgmStyle ?? ""),
      outputFile: "output/final.mp4",
      captionsFile: "captions/captions.srt",
      shots
    };
    const manifestPath = join(projectDir, "render-manifest.json");
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), "utf8");

    const workerScript = join(repoRootFromCwd(), "workers", "media", "render.py");
    context.log(`开始渲染 ${shots.length} 个镜头…`);
    await execFileAsync("python3", [workerScript, "--project-dir", projectDir, "--manifest", manifestPath], {
      signal: context.signal,
      killProcessGroup: true,
      onStdoutLine: (line) => {
        if (line.startsWith("Clip ") || line.startsWith("WARNING:") || line.startsWith("Mixing BGM:")) {
          context.log(line);
        }
      }
    });
    const outputPath = join(projectDir, manifest.outputFile);
    const ref = await storeFile(context, outputPath, {
      kind: "video",
      name: "final.mp4",
      mime: "video/mp4",
      meta: { width: size.width, height: size.height, durationSeconds: storyboard.durationSeconds }
    });
    context.log("渲染完成");
    return { video: ref, manifest };
  }
});

export const renderNodes: NodeModule[] = [renderVideoNode];

/** 供其他节点复用：按 profile 判断是否有远端视频能力。 */
export { providersFor };
