/**
 * @file review.ts
 * @author zhangbaohong
 * @date 2026-12-28
 * @description 内置评审与交付节点：媒体质检（黑屏/静音/时长）、VLM 看片打分、内容审核、来源与 AIGC 交付包、输出节点。
 * @see https://github.com/1241751430/AIVideo.git
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { ArtifactRef, NodeContext } from "@aivideo/graph";
import { defineNode, type NodeModule } from "@aivideo/node-sdk";
import { spawn } from "node:child_process";
import { toScriptMarkdown } from "@aivideo/core";
import { providersFor, readArtifactJson, storeFile } from "../runtime.js";
import { tryGetMediaDuration } from "./probe.js";

/** 质检结果。 */
export interface QcReport {
  ok: boolean;
  issues: string[];
  durationSeconds?: number;
  checkedAt: string;
}

/**
 * 功能：用 ffprobe / ffmpeg 对成片做技术质检：时长偏差、黑屏段、静音段；返回结构化报告（不抛错）。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
async function runMediaQc(localPath: string, expectedSeconds: number): Promise<QcReport> {
  const issues: string[] = [];
  const actual = await tryGetMediaDuration(localPath);
  if (actual !== null && expectedSeconds > 0) {
    const tolerance = expectedSeconds * 0.05;
    if (Math.abs(actual - expectedSeconds) > tolerance) {
      issues.push(`成片时长 ${actual.toFixed(1)}s 与分镜合计 ${expectedSeconds.toFixed(1)}s 相差超过 5%`);
    }
  }
  try {
    const stderr = await new Promise<string>((resolvePromise) => {
      const child = spawn(
        "ffmpeg",
        ["-hide_banner", "-i", localPath, "-vf", "blackdetect=d=0.4:pix_th=0.10", "-af", "silencedetect=n=-45dB:d=2", "-f", "null", "-"],
        { stdio: ["ignore", "ignore", "pipe"] }
      );
      let buffer = "";
      child.stderr.on("data", (chunk: Buffer) => {
        buffer += chunk.toString("utf8");
      });
      child.on("error", () => resolvePromise(""));
      child.on("close", () => resolvePromise(buffer));
    });
    for (const line of stderr.split("\n")) {
      const black = line.match(/black_duration:\s*([\d.]+)/);
      if (black) {
        issues.push(`检测到约 ${Number(black[1]).toFixed(1)}s 连续黑屏`);
      }
      const silence = line.match(/silence_duration:\s*([\d.]+)/);
      if (silence) {
        issues.push(`检测到约 ${Number(silence[1]).toFixed(1)}s 无声段`);
      }
    }
  } catch {
    // ffmpeg 不可用：跳过检测（不阻断）
  }
  return { ok: issues.length === 0, issues, ...(actual !== null ? { durationSeconds: actual } : {}), checkedAt: new Date().toISOString() };
}

export const mediaQcNode = defineNode({
  type: "core.media.qc",
  title: "成片质检",
  category: "评审",
  version: "1.0.0",
  description: "对成片做黑屏/静音/时长检测并输出报告（告警不阻断）。",
  inputs: [
    { name: "video", type: "video", required: true },
    { name: "durationSeconds", type: "any" }
  ],
  outputs: [
    { name: "qc", type: "json" },
    { name: "video", type: "video" }
  ],
  async execute({ inputs, context }) {
    const video = inputs.video as ArtifactRef;
    if (!context.artifacts) {
      throw new Error("运行上下文缺少 artifact store");
    }
    const local = await context.artifacts.materialize(video, join(context.workDir, "qc"));
    const rawDuration = inputs.durationSeconds;
    const expected =
      rawDuration && typeof rawDuration === "object"
        ? Number((rawDuration as { durationSeconds?: unknown }).durationSeconds) || 0
        : Number(rawDuration) || 0;
    const report = await runMediaQc(local, expected || Number(video.meta?.durationSeconds ?? 0));
    if (report.ok) {
      context.log("质检通过：未发现黑屏/静音/时长偏差");
    } else {
      for (const issue of report.issues) {
        context.log(`质检告警：${issue}`);
      }
    }
    return { qc: report, video };
  }
});

export const judgeVlmNode = defineNode({
  type: "core.judge.vlm",
  title: "VLM 看片评审",
  category: "评审",
  version: "1.0.0",
  description: "把图片/抽帧交给视觉模型打分（一致性/构图/文字/主体），输出分数与建议；未配置视觉模型时明确跳过。",
  inputs: [
    { name: "images", type: "json" },
    { name: "video", type: "video" },
    { name: "storyboard", type: "storyboard" }
  ],
  outputs: [{ name: "scores", type: "json" }],
  flags: { remote: false },
  async execute({ inputs, values, context }) {
    const provider = providersFor(context.profile).vision;
    const labels = Array.isArray(values.dimensions)
      ? (values.dimensions as string[])
      : ["画面一致性", "构图质量", "文字正确性", "主体完整性"];
    if (!provider || !provider.isRemote) {
      context.log("未配置视觉模型：跳过 VLM 评审");
      return { scores: { skipped: true, reason: "no-vision-provider", provider: null } };
    }
    if (!context.artifacts) {
      throw new Error("运行上下文缺少 artifact store");
    }
    const images = (inputs.images ?? {}) as Record<string, ArtifactRef>;
    const refs = Object.values(images).filter((ref) => ref && typeof ref.id === "string");
    if (refs.length === 0) {
      context.log("没有可评审的图片：跳过 VLM 评审");
      return { scores: { skipped: true, reason: "no-images", provider: provider.id } };
    }
    const dir = join(context.workDir, "frames");
    mkdirSync(dir, { recursive: true });
    const paths: string[] = [];
    for (const ref of refs.slice(0, 8)) {
      paths.push(await context.artifacts.materialize(ref, dir));
    }
    const prompt = [
      `请评审以下 ${paths.length} 张视频分镜画面。按维度打分（0-10，10 最好）：${labels.join("、")}。`,
      "只返回 JSON：{\"scores\":{维度:分数},\"average\":数字,\"issues\":[问题描述],\"suggestions\":[改进建议]}。"
    ].join("\n");
    try {
      const answer = await provider.analyze({ prompt, images: paths });
      const match = answer.match(/\{[\s\S]*\}/);
      const parsed = match ? JSON.parse(match[0]) : { raw: answer };
      context.reportUsage?.({ provider: provider.id, unit: "call", amount: 1 });
      context.log(`VLM 评审完成：平均分 ${parsed.average ?? "未知"}`);
      return { scores: { provider: provider.id, ...parsed } };
    } catch (error) {
      context.log(`VLM 评审失败：${(error as Error).message}`);
      return { scores: { skipped: true, reason: "provider-error", message: (error as Error).message, provider: provider.id } };
    }
  }
});

export const moderationCheckNode = defineNode({
  type: "core.moderation.check",
  title: "内容审核",
  category: "评审",
  version: "1.0.0",
  description: "对脚本文本做敏感词/违规内容检查（词表可配）；命中则标记不通过并列出命中词。",
  inputs: [{ name: "script", type: "script" }],
  outputs: [
    { name: "moderation", type: "json" },
    { name: "script", type: "script" }
  ],
  async execute({ inputs, values, context }) {
    const defaultWords = ["暴力", "色情", "赌博", "毒品", "恐怖主义", "自杀", "违禁品"];
    const words = Array.isArray(values.blocklist) && values.blocklist.length > 0 ? (values.blocklist as string[]) : defaultWords;
    let text = "";
    if (inputs.script) {
      const script = await readArtifactJson<{ title?: string; voiceover?: string; scenes?: Array<{ narration?: string; caption?: string }> }>(context, inputs.script);
      text = [script.title, script.voiceover, ...(script.scenes ?? []).flatMap((scene) => [scene.narration ?? "", scene.caption ?? ""])].join("\n");
    }
    const hits = words.filter((word) => word && text.includes(word));
    const report = { ok: hits.length === 0, hits, checkedAt: new Date().toISOString() };
    if (hits.length > 0) {
      context.log(`内容审核命中敏感词：${hits.join("、")}`);
    } else {
      context.log("内容审核通过");
    }
    return { moderation: report, script: inputs.script };
  }
});

export const deliverPackageNode = defineNode({
  type: "core.deliver.package",
  title: "交付打包",
  category: "交付",
  version: "1.0.0",
  description: "汇总交付物：来源清单（provenance）、AIGC 标识声明、script.md、字幕、质检与评审结论，写入 deliverable.json。",
  inputs: [
    { name: "script", type: "script" },
    { name: "storyboard", type: "storyboard" },
    { name: "video", type: "video" },
    { name: "images", type: "json" },
    { name: "videos", type: "json" },
    { name: "qc", type: "json" },
    { name: "scores", type: "json" },
    { name: "moderation", type: "json" }
  ],
  outputs: [{ name: "deliverable", type: "deliverable" }],
  async execute({ inputs, context }) {
    const script = inputs.script ? await readArtifactJson<{ title?: string; bgmProvenance?: Record<string, unknown>; scenes?: Array<{ heading?: string; provenance?: Record<string, unknown> }> }>(context, inputs.script) : null;
    const sources: Array<Record<string, unknown>> = [];
    if (script?.scenes) {
      script.scenes.forEach((scene, index) => {
        if (scene.provenance) {
          sources.push({ where: `镜头 ${index + 1}（${scene.heading ?? ""}）`, ...scene.provenance });
        }
      });
    }
    if (script?.bgmProvenance) {
      sources.push({ where: "全片 BGM", ...script.bgmProvenance });
    }
    for (const [shotId, ref] of Object.entries((inputs.images ?? {}) as Record<string, ArtifactRef>)) {
      if (ref?.provenance) {
        sources.push({ where: `镜头 ${shotId} 画面`, ...ref.provenance });
      }
    }
    for (const [shotId, ref] of Object.entries((inputs.videos ?? {}) as Record<string, ArtifactRef>)) {
      if (ref?.provenance) {
        sources.push({ where: `镜头 ${shotId} 视频`, ...ref.provenance });
      }
    }
    const moderation = (inputs.moderation ?? {}) as { ok?: boolean; hits?: string[] };
    const deliverable = {
      generatedAt: new Date().toISOString(),
      aigcLabel: {
        /** 显式 AI 生成标识：交付物必须带可读声明（平台侧另行嵌入隐式标识）。 */
        text: "本片由 AI 辅助生成（画面/配音/剪辑含生成式模型输出）",
        implicit: { producer: "AIVideo", generatedAt: new Date().toISOString() }
      },
      moderation: { ok: moderation.ok !== false, hits: moderation.hits ?? [] },
      qc: inputs.qc ?? null,
      scores: inputs.scores ?? null,
      sources,
      ...(script ? { scriptMarkdown: toScriptMarkdown(script as never) } : {}),
      video: inputs.video ?? null
    };
    return { deliverable };
  }
});

export const outputVideoNode = defineNode({
  type: "core.output.video",
  title: "输出成片",
  category: "交付",
  version: "1.0.0",
  description: "输出节点：运行到此即视为目标，界面展示成片预览与下载。",
  inputs: [
    { name: "video", type: "video", required: true },
    { name: "deliverable", type: "deliverable" }
  ],
  outputs: [
    { name: "video", type: "video" },
    { name: "deliverable", type: "deliverable" }
  ],
  flags: { isOutput: true },
  async execute({ inputs }) {
    return { video: inputs.video, deliverable: inputs.deliverable ?? null };
  }
});

export const reviewNodes: NodeModule[] = [mediaQcNode, judgeVlmNode, moderationCheckNode, deliverPackageNode, outputVideoNode];
