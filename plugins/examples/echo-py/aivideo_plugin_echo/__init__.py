"""
@file __init__.py
@author zhangbaohong
@date 2026-12-28
@description 示例 Python 插件：文本反转与字数统计节点，演示 aivideo_nodes SDK 的 @node 装饰器与 serve 桥。
@see https://github.com/1241751430/AIVideo.git
"""
from aivideo_nodes import node, ok


@node(
    "example.python_echo",
    title="示例·文本反转（Python）",
    category="示例",
    version="1.0.0",
    description="把输入文本反转并统计字数，用来验证 Python 插件桥（NDJSON JSON-RPC）工作正常。",
    inputs={"text": {"type": "text", "required": True}},
    outputs={"reversed": {"type": "text"}, "length": {"type": "number"}},
)
def reverse_text(inputs, values, context):
    """
    功能：反转输入文本并返回长度（节点执行函数）。
    @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
    """
    text = str(inputs.get("text", ""))
    context.progress(0.5)
    context.log("python echo 节点执行")
    return ok(reversed=text[::-1], length=len(text))
