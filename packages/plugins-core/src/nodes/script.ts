/**
 * @file script.ts
 * @author zhangbaohong
 * @date 2026-12-28
 * @description 内置脚本节点：输入 brief、技能选择、脚本生成、分镜构建（复用 core 的纯函数层：台词逐字还原、来源声明校验）。
 * @see https://github.com/1241751430/AIVideo.git
 */
import {
  BriefDocument,
  GenerateRequest,
  ScriptPackage,
  SkillDefinition,
  Storyboard,
  buildBrief,
  buildLocalScriptPackage,
  buildScriptSystemPrompt,
  buildScriptUserPrompt,
  buildStoryboard,
  buildCaptions,
  getSkillById,
  normalizeScriptPackage,
  safeParseJson,
  selectSkill
} from "@aivideo/core";
import { defineNode, type NodeModule } from "@aivideo/node-sdk";
import { providersFor, readArtifactJson } from "../runtime.js";

/** brief 节点产出的种子对象：持有请求参数与参考图引用。 */
export interface BriefSeed {
  theme?: string;
  content?: string;
  dialogue?: string;
  skill: string;
  durationSeconds: number;
  aspectRatio: string;
  language: string;
  platform: string;
  /** 上传参考图的 CAS 引用（按上传顺序，下标即镜头绑定关系）。 */
  imageRefs?: Array<{ id: string; mime: string; size: number; name?: string }>;
}

/**
 * 功能：把 BriefSeed 转成 core 的 GenerateRequest（images 用引用名占位，真实内容在素材节点按引用物化）。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
export function toGenerateRequest(seed: BriefSeed): GenerateRequest {
  const imageNames = (seed.imageRefs ?? []).map((ref, index) => ref.name || `image-${index + 1}.png`);
  return {
    theme: seed.theme,
    content: seed.content,
    ...(seed.dialogue ? { dialogue: seed.dialogue } : {}),
    images: imageNames,
    skill: (seed.skill || "auto") as GenerateRequest["skill"],
    mode: "video",
    aspectRatio: seed.aspectRatio || "9:16",
    durationSeconds: Number(seed.durationSeconds) || 30,
    language: seed.language || "zh-CN",
    platform: seed.platform || "douyin"
  };
}

export const inputBriefNode = defineNode({
  type: "core.input.brief",
  title: "创作简报",
  category: "输入",
  version: "1.0.0",
  description: "填写主题/内容/台词/时长/比例/平台与参考图；快捷出片表单由该节点的参数派生。",
  inputs: [
    { name: "theme", type: "text", widget: { kind: "text", placeholder: "视频主题" }, description: "视频主题" },
    { name: "content", type: "text", widget: { kind: "textarea", placeholder: "主要内容 / 卖点" }, description: "主要内容或卖点" },
    { name: "dialogue", type: "text", widget: { kind: "textarea", placeholder: "可选：指定台词，逐字使用" }, description: "用户台词（逐字使用，不得改写）" },
    {
      name: "durationSeconds",
      type: "number",
      default: 30,
      widget: { kind: "number", min: 1, max: 600, step: 1 },
      description: "成片时长（秒）"
    },
    {
      name: "aspectRatio",
      type: "text",
      default: "9:16",
      widget: { kind: "select", options: ["9:16", "16:9", "1:1", "4:5"] },
      description: "画面比例"
    },
    { name: "language", type: "text", default: "zh-CN", widget: { kind: "text" }, description: "语种" },
    {
      name: "platform",
      type: "text",
      default: "douyin",
      widget: { kind: "select", options: ["douyin", "xiaohongshu", "bilibili", "kuaishou", "youtube"] },
      description: "发布平台"
    },
    { name: "skill", type: "text", default: "auto", widget: { kind: "text" }, description: "技能 id 或 auto" },
    {
      name: "images",
      type: "json",
      widget: { kind: "json", placeholder: "[{\"id\":\"<artifact>\",\"mime\":\"image/png\",\"size\":0}]" },
      description: "参考图 ArtifactRef 数组（可选）"
    }
  ],
  outputs: [{ name: "brief", type: "brief" }],
  async execute({ inputs }) {
    const images = Array.isArray(inputs.images) ? (inputs.images as BriefSeed["imageRefs"]) : [];
    const seed: BriefSeed = {
      theme: typeof inputs.theme === "string" ? inputs.theme : undefined,
      content: typeof inputs.content === "string" ? inputs.content : undefined,
      dialogue: typeof inputs.dialogue === "string" && inputs.dialogue.trim() ? inputs.dialogue : undefined,
      skill: typeof inputs.skill === "string" && inputs.skill.trim() ? inputs.skill : "auto",
      durationSeconds: Number(inputs.durationSeconds) || 30,
      aspectRatio: String(inputs.aspectRatio || "9:16"),
      language: String(inputs.language || "zh-CN"),
      platform: String(inputs.platform || "douyin"),
      ...(images && images.length > 0 ? { imageRefs: images } : {})
    };
    return { brief: seed };
  }
});

export const skillSelectNode = defineNode({
  type: "core.skill.select",
  title: "选择创作技能",
  category: "脚本",
  version: "1.0.0",
  description: "skill=auto 时优先让文本模型分类，失败回退关键词启发式；也可在工作流里写死技能 id。",
  inputs: [{ name: "brief", type: "brief", required: true }],
  outputs: [
    { name: "skill", type: "skill" },
    { name: "brief", type: "brief" }
  ],
  flags: { remote: true },
  async execute({ inputs, context }) {
    const seed = (await readArtifactJson<BriefSeed>(context, inputs.brief));
    const providers = providersFor(context.profile);
    const request = toGenerateRequest(seed);
    let skill: SkillDefinition;
    if (request.skill && request.skill !== "auto") {
      const found = getSkillById(request.skill);
      if (!found) {
        throw new Error(`未知技能：${request.skill}`);
      }
      skill = found;
    } else {
      // 远端分类是否真的发出，取决于 selectSkill 内部走没走模型：包一层生成函数拿到事实，再记账。
      let usedRemoteText = false;
      let selection = providers;
      if (providers.text?.isRemote) {
        const text = providers.text;
        const wrapped = Object.create(text) as typeof text;
        wrapped.generateText = async (input) => {
          usedRemoteText = true;
          return text.generateText(input);
        };
        selection = { ...providers, text: wrapped };
      }
      skill = await selectSkill(request, selection);
      if (usedRemoteText && providers.text) {
        context.reportUsage?.({ provider: providers.text.id, unit: "call", amount: 1 });
      }
    }
    const brief = buildBrief(request, skill);
    return { skill, brief: { ...brief, imageRefs: seed.imageRefs ?? [] } };
  }
});

export const scriptGenerateNode = defineNode({
  type: "core.script.generate",
  title: "生成脚本",
  category: "脚本",
  version: "1.0.0",
  description: "文本模型生成脚本 JSON（失败自动回退本地规则）；用户台词逐字还原、来源声明强校验。",
  inputs: [
    { name: "brief", type: "brief", required: true },
    { name: "skill", type: "skill" }
  ],
  outputs: [
    { name: "script", type: "script" },
    { name: "brief", type: "brief" }
  ],
  flags: { remote: true },
  async execute({ inputs, context }) {
    const brief = await readArtifactJson<BriefDocument & { imageRefs?: BriefSeed["imageRefs"] }>(context, inputs.brief);
    const skill = (await readArtifactJson<SkillDefinition>(context, inputs.skill)) ?? getSkillById(brief.selectedSkillId);
    if (!skill) {
      throw new Error("缺少技能定义：请连接 core.skill.select 节点");
    }
    const providers = providersFor(context.profile);
    const request = toGenerateRequest({
      theme: brief.theme,
      content: brief.content,
      dialogue: brief.dialogue,
      skill: brief.selectedSkillId,
      durationSeconds: brief.durationSeconds,
      aspectRatio: brief.aspectRatio,
      language: brief.language,
      platform: brief.platform,
      imageRefs: brief.imageRefs
    });
    let script: ScriptPackage;
    if (providers.text && providers.text.isRemote) {
      try {
        const raw = await providers.text.generateText({
          systemPrompt: buildScriptSystemPrompt(skill, brief),
          userPrompt: buildScriptUserPrompt(brief)
        });
        const parsed = safeParseJson<ScriptPackage>(raw);
        if (parsed && Array.isArray(parsed.scenes) && parsed.scenes.length > 0) {
          script = normalizeScriptPackage(parsed, brief);
        } else {
          context.log("远端模型返回结构不完整，回退本地规则脚本");
          script = buildLocalScriptPackage(brief, skill);
        }
        context.reportUsage?.({ provider: providers.text.id, unit: "call", amount: 1 });
      } catch (error) {
        context.log(`远端脚本生成失败，回退本地规则：${(error as Error).message}`);
        script = buildLocalScriptPackage(brief, skill);
      }
    } else {
      script = buildLocalScriptPackage(brief, skill);
    }
    void request;
    return { script, brief };
  }
});

export const storyboardBuildNode = defineNode({
  type: "core.storyboard.build",
  title: "构建分镜",
  category: "脚本",
  version: "1.0.0",
  description: "由脚本 scenes 构建分镜（镜别、转场、参考图绑定、角色外观已拼入 visualPrompt）。",
  inputs: [
    { name: "brief", type: "brief", required: true },
    { name: "script", type: "script", required: true }
  ],
  outputs: [
    { name: "storyboard", type: "storyboard" },
    { name: "captions", type: "captions" }
  ],
  async execute({ inputs, context }) {
    const brief = await readArtifactJson<BriefDocument & { imageRefs?: unknown[] }>(context, inputs.brief);
    const script = await readArtifactJson<ScriptPackage>(context, inputs.script);
    const providers = providersFor(context.profile);
    const hasRemoteVisual = Boolean(
      (providers.video && providers.video.isRemote) || (providers.image && providers.image.isRemote)
    );
    const request = toGenerateRequest({
      theme: brief.theme,
      content: brief.content,
      dialogue: brief.dialogue,
      skill: brief.selectedSkillId,
      durationSeconds: brief.durationSeconds,
      aspectRatio: brief.aspectRatio,
      language: brief.language,
      platform: brief.platform,
      imageRefs: (brief.imageRefs as BriefSeed["imageRefs"]) ?? []
    });
    const storyboard: Storyboard = buildStoryboard(request, script, hasRemoteVisual);
    const captions = buildCaptions(storyboard);
    return { storyboard, captions };
  }
});

export const scriptNodes: NodeModule[] = [
  inputBriefNode,
  skillSelectNode,
  scriptGenerateNode,
  storyboardBuildNode
];
