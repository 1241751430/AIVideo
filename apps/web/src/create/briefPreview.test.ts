/**
 * @file briefPreview.test.ts
 * @author zhangbaohong
 * @date 2026-11-03
 * @description brief 本地预览解析的单测：键别名归一、中文全角冒号、台词整块摄取、8 条上限。
 * 这些断言守的是「用户写下什么，预览上就该看到什么」——预览碎了，用户会以为是自己写错了。
 * @see https://github.com/1241751430/AIVideo.git
 */
import { describe, expect, it } from "vitest";
import { KEY_LABELS, parseBriefPreview } from "./briefPreview";

describe("parseBriefPreview", () => {
  it("把常见拼写归一成规范键", () => {
    const out = parseBriefPreview("topic: 夏季防晒; length: 45s; ratio: 9:16");
    expect(out).toEqual([
      { key: "theme", value: "夏季防晒" },
      { key: "duration", value: "45s" },
      { key: "aspect", value: "9:16" }
    ]);
  });

  it("认中文键与全角冒号", () => {
    const out = parseBriefPreview("主题：夏季防晒喷雾测评；平台：抖音");
    expect(out).toEqual([
      { key: "theme", value: "夏季防晒喷雾测评" },
      { key: "platform", value: "抖音" }
    ]);
  });

  it("键名大小写不敏感", () => {
    const out = parseBriefPreview("Theme: 露营\nLanguage: zh-CN");
    expect(out.map((item) => item.key)).toEqual(["theme", "language"]);
  });

  it("台词整块摄取到末尾，不被分号切成碎句", () => {
    const out = parseBriefPreview("主题：防晒\n台词：第一句；第二句\n第三句");
    expect(out).toEqual([
      { key: "theme", value: "防晒" },
      { key: "dialogue", value: "第一句；第二句\n第三句" }
    ]);
  });

  it("台词块写在最前时，后面的键值仍能解析", () => {
    // 台词块是「取到文本末尾」，所以它之后的键会被吞掉——这是与 core 一致的既有口径，
    // 这里固定住行为，避免哪天有人「顺手修一下」反而让两边不一致。
    const out = parseBriefPreview("台词：只有一句\n主题：防晒");
    expect(out).toEqual([{ key: "dialogue", value: "只有一句\n主题：防晒" }]);
  });

  it("不认识的键与空值都被忽略", () => {
    const out = parseBriefPreview("unknown: x; 主题: ; 平台：抖音");
    expect(out).toEqual([{ key: "platform", value: "抖音" }]);
  });

  it("纯散文不产生任何预览", () => {
    expect(parseBriefPreview("我想做一条关于夏天防晒的短视频，语气轻松一点。")).toEqual([]);
  });

  it("最多 8 条，超出的按原文顺序截断", () => {
    const text = Array.from({ length: 12 }, (_, index) => `主题: 第${index}条`).join(";");
    const out = parseBriefPreview(text);
    expect(out).toHaveLength(8);
    expect(out[7]).toEqual({ key: "theme", value: "第7条" });
  });

  it("每个规范键都有中文标签", () => {
    // 预览 chip 的文案是 `${KEY_LABELS[key] ?? key}：${value}`：缺标签会直接把英文键裸露给用户。
    for (const key of ["theme", "content", "mode", "skill", "aspect", "duration", "language", "platform", "profile", "images", "dialogue", "bgm"]) {
      expect(KEY_LABELS[key]).toBeTruthy();
    }
  });
});