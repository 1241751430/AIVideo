/**
 * @file runtime.ts
 * @author zhangbaohong
 * @date 2026-12-28
 * @description 内置节点的运行时辅助：按 profile 取 provider 选择、读配置/解析产物、构建远端可用性判定与运行环境。
 * @see https://github.com/1241751430/AIVideo.git
 */
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import {
  AppConfig,
  ProviderSelection,
  loadConfig,
  loadDotEnv
} from "@aivideo/core";
import { createProviderSelection, resolveOrchestratorProvider } from "@aivideo/providers";
import type { ArtifactRef, NodeContext } from "@aivideo/graph";

let cachedConfig: { root: string; config: AppConfig } | null = null;

/**
 * 功能：加载（并缓存）当前工作目录下的应用配置，同时把 .env 注入环境变量。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
export function appConfig(root: string = process.cwd()): AppConfig {
  if (cachedConfig && cachedConfig.root === root) {
    return cachedConfig.config;
  }
  loadDotEnv(root);
  const config = loadConfig(root);
  cachedConfig = { root, config };
  return config;
}

/**
 * 功能：清空配置缓存（设置页保存后调用，让新配置立即生效）。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
export function invalidateConfigCache(): void {
  cachedConfig = null;
}

/**
 * 功能：按 profile（缺省自动推断）取当前生效的 provider 选择；节点每次执行现取，配置改动即生效。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
export function providersFor(profile?: string): ProviderSelection {
  return createProviderSelection(appConfig(), profile);
}

/**
 * 功能：取编排（agent 组装工作流）用文本模型：profile.orchestrator 优先，缺省回退 text。
 * 调用方需检查 isRemote——local-rule-text 之类本地兜底无法胜任编排，应向用户明示配置降级而不是硬跑。
 * @author zhangbaohong  @date 2026-12-30  @see https://github.com/1241751430/AIVideo.git
 */
export function orchestratorFor(profile?: string): { provider: ReturnType<typeof providersFor>["text"]; dedicated: boolean } | null {
  const resolved = resolveOrchestratorProvider(appConfig(), profile);
  if (!resolved) {
    return null;
  }
  return { provider: resolved.provider, dedicated: resolved.dedicated };
}

/**
 * 功能：解析远端 profile 的环境指纹（profile 名 + 各能力 provider id/模型），参与节点缓存键，换模型后不复用旧产物。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
export function profileEnvironment(profile?: string): string {
  const config = appConfig();
  const selection = providersFor(profile);
  const parts: string[] = [];
  for (const key of ["text", "image", "video", "speech", "music", "vision"] as const) {
    const provider = selection[key];
    if (!provider) {
      parts.push(`${key}:none`);
      continue;
    }
    const providerConfig = config.providers[provider.id];
    parts.push(`${key}:${provider.id}:${providerConfig?.model ?? ""}`);
  }
  return parts.join("|");
}

/**
 * 功能：读取 JSON 产物：优先走上下文 artifact store（CAS），否则按本地文件路径读。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
export async function readArtifactJson<T>(context: NodeContext, value: unknown): Promise<T> {
  // 只有同时带 id 与 mime 的对象才是 CAS 引用；业务对象（如 SkillDefinition 自带 id）直接当值用。
  if (value && typeof value === "object" && typeof (value as ArtifactRef).id === "string" && typeof (value as ArtifactRef).mime === "string" && context.artifacts) {
    return context.artifacts.readJson<T>(value as ArtifactRef);
  }
  if (value && typeof value === "object") {
    return value as T;
  }
  throw new Error("缺少结构化输入（应为 JSON 产物引用或对象）");
}

/**
 * 功能：把本地文件吸入 CAS 并打上语义元数据，返回产物引用。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
export async function storeFile(
  context: NodeContext,
  path: string,
  meta: Partial<ArtifactRef>
): Promise<ArtifactRef> {
  if (!context.artifacts) {
    throw new Error("运行上下文缺少 artifact store");
  }
  return context.artifacts.putFile(path, meta);
}

/**
 * 功能：把产物物化到节点工作目录（作为外部工具输入），返回本地绝对路径。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
export async function materialize(context: NodeContext, ref: ArtifactRef, filename?: string): Promise<string> {
  if (!context.artifacts) {
    throw new Error("运行上下文缺少 artifact store");
  }
  const dir = resolve(context.workDir, "inputs");
  return context.artifacts.materialize(ref, dir, filename);
}

/**
 * 功能：判断项目根下 ffmpeg/ffprobe/python3 是否可用（供渲染节点提前给出明确错误）。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
export function repoRootFromCwd(): string {
  const cwd = process.cwd();
  return existsSync(resolve(cwd, "workers", "media", "render.py")) ? cwd : resolve(cwd, "..", "..");
}
