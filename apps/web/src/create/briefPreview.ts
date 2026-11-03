/**
 * @file briefPreview.ts
 * @author zhangbaohong
 * @date 2026-11-03
 * @description 创建卡片左侧 brief 的本地预览解析：把「键：值」分段翻成预览 chips，并整块摘出台词。
 * 这里刻意与后端解析保持同口径（键别名、台词整块摄取），但只用于预览——最终以服务端解析结果为准。
 * 从 CreateCard.tsx 抽出，是因为它是纯函数：拆出来才能单测，也让 1000 行的组件只剩状态与交互。
 * @see https://github.com/1241751430/AIVideo.git
 */

/** 本地镜像 core BRIEF_KEY_MAP 的常见拼写 → 规范键。 */
export const BRIEF_KEY_ALIASES: Record<string, string> = {
  theme: "theme",
  topic: "theme",
  title: "theme",
  "主题": "theme",
  "标题": "theme",
  content: "content",
  brief: "content",
  description: "content",
  "内容": "content",
  "主要内容": "content",
  mode: "mode",
  "模式": "mode",
  "输出模式": "mode",
  skill: "skill",
  "模板": "skill",
  "风格模板": "skill",
  aspect: "aspect",
  ratio: "aspect",
  aspectratio: "aspect",
  "比例": "aspect",
  "视频比例": "aspect",
  duration: "duration",
  length: "duration",
  "时长": "duration",
  "视频时长": "duration",
  language: "language",
  lang: "language",
  "语言": "language",
  platform: "platform",
  "平台": "platform",
  profile: "profile",
  provider: "profile",
  providerprofile: "profile",
  "模型配置": "profile",
  "配置档": "profile",
  image: "images",
  images: "images",
  "图片": "images",
  "参考图片": "images",
  dialogue: "dialogue",
  lines: "dialogue",
  "台词": "dialogue",
  "对白": "dialogue",
  "脚本台词": "dialogue",
  bgm: "bgm",
  music: "bgm",
  "音乐": "bgm",
  "背景音乐": "bgm"
};

/**
 * 台词块的起始标记：与 core 的 `DIALOGUE_BLOCK_PATTERN` 同口径。台词的值是**整段原文**而不是「一段键值对」——
 * 它带分号、换行，正是 brief 的分段符，后台是整块摄取的，前端预览也必须同样先整块摘走，
 * 否则用户在这里看到的预览是一地碎句，还以为自己写错了。
 */
export const DIALOGUE_BLOCK_PATTERN = /^[ \t]*(?:台词|对白|脚本台词|dialogue)[ \t]*[:：]/im;

/** 规范键在预览 chip 上显示的中文标签。 */
export const KEY_LABELS: Record<string, string> = {
  theme: "主题",
  content: "内容",
  mode: "模式",
  skill: "模板",
  aspect: "比例",
  duration: "时长",
  language: "语言",
  platform: "平台",
  profile: "配置",
  images: "参考图",
  dialogue: "台词",
  bgm: "背景音乐"
};

/** 预览最多展示的分段数：再多就会把输入框挤走，用户也不是靠它核对全文。 */
const MAX_PREVIEW_ITEMS = 8;

/**
 * @author zhangbaohong  @date 2026-11-03  @see https://github.com/1241751430/AIVideo.git
 * 功能：前端镜像解析 brief 的「键：值」分段，仅用于预览展示（最终以后端解析为准）。
 * 台词块整段取走到文本末尾（与 core 的 `extractDialogueBlock` 一致），否则它的分号/换行会被切成碎句。
 * @param text brief 原文
 * @returns 至多 8 条「规范键 + 原文值」，顺序与原文一致
 */
export function parseBriefPreview(text: string): Array<{ key: string; value: string }> {
  const out: Array<{ key: string; value: string }> = [];
  const dialogueMatch = DIALOGUE_BLOCK_PATTERN.exec(text);
  const head = dialogueMatch ? text.slice(0, dialogueMatch.index) : text;
  const dialogue = dialogueMatch ? text.slice(dialogueMatch.index + dialogueMatch[0].length).trim() : "";
  for (const seg of head.split(/[;\n；]+/)) {
    const match = seg.trim().match(/^([^:：]{1,16})\s*[:：]\s*(.+)$/);
    if (!match) {
      continue;
    }
    const rawKey = (match[1] ?? "").trim().toLowerCase();
    const value = (match[2] ?? "").trim();
    const canonical = BRIEF_KEY_ALIASES[rawKey];
    if (canonical && value) {
      out.push({ key: canonical, value });
    }
  }
  if (dialogue) {
    out.push({ key: "dialogue", value: dialogue });
  }
  return out.slice(0, MAX_PREVIEW_ITEMS);
}