/**
 * @file index.js
 * @author zhangbaohong
 * @date 2026-12-28
 * @description 示例 TS/JS 插件：文本回显节点 + 字数统计节点，演示插件清单指向的 ESM 入口导出 nodes 数组。
 * @see https://github.com/1241751430/AIVideo.git
 */

/** 示例节点：把输入文本包一层括号回显，并输出字数。 */
const echoNode = {
  definition: {
    type: "example.echo_ts",
    title: "示例·文本回显（TS）",
    category: "示例",
    version: "1.0.0",
    description: "把输入文本原样回显并统计字符数，用来验证 TS 插件被正确加载与执行。",
    inputs: [
      { name: "text", type: "text", required: true, widget: { kind: "text", placeholder: "输入一段文本" } },
      { name: "prefix", type: "text", default: "=>", widget: { kind: "text" } }
    ],
    outputs: [
      { name: "out", type: "text" },
      { name: "length", type: "number" }
    ]
  },
  async execute({ inputs }) {
    const text = String(inputs.text ?? "");
    const prefix = String(inputs.prefix ?? "=>");
    return { out: `${prefix} ${text}`, length: text.length };
  }
};

export const nodes = [echoNode];
export default { nodes };
