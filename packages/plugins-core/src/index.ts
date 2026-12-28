/**
 * @file index.ts
 * @author zhangbaohong
 * @date 2026-12-28
 * @description @aivideo/plugins-core 统一出口：导出内置节点模块列表与运行时辅助，供服务端/CLI 注册进图内核。
 * @see https://github.com/1241751430/AIVideo.git
 */
import type { NodeModule } from "@aivideo/node-sdk";
import { scriptNodes } from "./nodes/script.js";
import { mediaNodes } from "./nodes/media.js";
import { audioNodes } from "./nodes/audio.js";
import { renderNodes } from "./nodes/render.js";
import { reviewNodes } from "./nodes/review.js";

export * from "./runtime.js";
export * from "./nodes/script.js";
export * from "./nodes/media.js";
export * from "./nodes/audio.js";
export * from "./nodes/render.js";
export * from "./nodes/review.js";
export * from "./nodes/probe.js";

/** 全部内置节点模块（顺序即面板分类顺序）。 */
export const builtinNodes: NodeModule[] = [
  ...scriptNodes,
  ...mediaNodes,
  ...audioNodes,
  ...renderNodes,
  ...reviewNodes
];
