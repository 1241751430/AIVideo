/**
 * @file index.ts
 * @author zhangbaohong
 * @date 2026-12-28
 * @description @aivideo/core 包的统一导出入口：brief、config、prompt（脚本/分镜/清单纯函数）、narration、render、renderManifest、shotFiles、skills、types、utils、voice。
 * 旧编排（workflow.ts）与旧阶段状态机已随平台化重写移除，底层确定性函数全部保留。
 * @see https://github.com/1241751430/AIVideo.git
 */

export * from "./brief.js";
export * from "./config.js";
export * from "./narration.js";
export * from "./prompt.js";
export * from "./render.js";
export * from "./renderManifest.js";
export * from "./shotFiles.js";
export * from "./skills.js";
export * from "./types.js";
export * from "./utils.js";
export * from "./voice.js";
