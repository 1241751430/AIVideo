"""
@file __init__.py
@author zhangbaohong
@date 2026-12-28
@description AIVideo Python 节点 SDK：@node 装饰器声明节点、ok/err 构造返回、serve() 实现 NDJSON JSON-RPC 桥协议（纯标准库）。
@see https://github.com/1241751430/AIVideo.git
"""
from __future__ import annotations

import json
import sys
import traceback
from typing import Any, Callable

PROTOCOL_VERSION = 1
_REGISTRY: dict[str, dict[str, Any]] = {}


def ok(**outputs: Any) -> dict[str, Any]:
    """
    功能：构造成功返回：outputs 按端口名索引。
    @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
    """
    return outputs


def err(message: str) -> dict[str, Any]:
    """
    功能：构造失败返回（一般直接抛 ValueError 即可，此函数用于显式返回错误对象）。
    @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
    """
    return {"error": message}


def node(
    node_type: str,
    *,
    title: str | None = None,
    category: str = "插件",
    version: str = "1.0.0",
    description: str | None = None,
    inputs: dict[str, dict[str, Any]] | None = None,
    outputs: dict[str, dict[str, Any]] | None = None,
    flags: dict[str, Any] | None = None,
) -> Callable[[Callable[..., Any]], Callable[..., Any]]:
    """
    功能：节点装饰器：把 Python 函数登记为图内核节点定义（输入/输出端口与执行函数）。
    @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
    """
    def decorator(fn: Callable[..., Any]) -> Callable[..., Any]:
        definition = {
            "type": node_type,
            "title": title or node_type,
            "category": category,
            "version": version,
            "inputs": [
                {"name": name, **spec} for name, spec in (inputs or {}).items()
            ],
            "outputs": [
                {"name": name, **spec} for name, spec in (outputs or {}).items()
            ],
        }
        if description:
            definition["description"] = description
        if flags:
            definition["flags"] = flags
        _REGISTRY[node_type] = {"definition": definition, "fn": fn}
        return fn
    return decorator


def definitions() -> list[dict[str, Any]]:
    """
    功能：返回本进程内已注册节点的定义列表（供 manifest 子命令打印）。
    @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
    """
    return [entry["definition"] for entry in _REGISTRY.values()]


def _write(payload: dict[str, Any]) -> None:
    """
    功能：向 stdout 写一行 NDJSON 消息并立即刷出。
    @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
    """
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
    sys.stdout.flush()


class _Context:
    """
    功能：节点执行上下文：进度/日志/取消信号/环境变量读取，对应 TS 侧 NodeContext。
    @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
    """

    def __init__(self, raw: dict[str, Any], request_id: str) -> None:
        """
        功能：从宿主发来的 context 对象初始化运行 id、节点 id、工作目录、取消标记与环境变量表。
        @author zhangbaohong  @date 2026-12-29  @see https://github.com/1241751430/AIVideo.git
        """
        self.run_id = raw.get("runId", "")
        self.node_id = raw.get("nodeId", "")
        self.work_dir = raw.get("workDir", ".")
        self.cancelled = False
        self._request_id = request_id
        self._env: dict[str, str] = raw.get("env", {})

    def log(self, message: str) -> None:
        """
        功能：发送日志事件到宿主。
        @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
        """
        _write({"type": "log", "id": self._request_id, "message": str(message)})

    def progress(self, fraction: float) -> None:
        """
        功能：发送进度事件（0..1）到宿主。
        @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
        """
        _write({"type": "progress", "id": self._request_id, "fraction": float(fraction)})

    def get_env(self, name: str) -> str | None:
        """
        功能：读取环境变量：宿主注入的 env 优先，其次进程环境。
        @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
        """
        return self._env.get(name) or None


def serve(module_path: str | None = None) -> None:
    """
    功能：常驻桥循环：读 stdin NDJSON 的 initialize/execute/cancel/shutdown，写回 result/error/progress/log。
    @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
    """
    if module_path:
        import importlib
        importlib.import_module(module_path)
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            message = json.loads(line)
        except json.JSONDecodeError:
            continue
        kind = message.get("type")
        request_id = str(message.get("id", ""))
        if kind == "initialize":
            _write({"type": "initialized", "id": request_id, "protocolVersion": PROTOCOL_VERSION, "nodes": definitions()})
        elif kind == "shutdown":
            _write({"type": "bye", "id": request_id})
            break
        elif kind == "cancel":
            for entry in _REGISTRY.values():
                entry["context_cancelled"] = request_id
        elif kind == "execute":
            node_type = message.get("nodeType", "")
            entry = _REGISTRY.get(node_type)
            if not entry:
                _write({"type": "error", "id": request_id, "message": f"unknown python node: {node_type}"})
                continue
            context = _Context(message.get("context", {}), request_id)
            try:
                result = entry["fn"](message.get("inputs", {}), message.get("values", {}), context)
                _write({"type": "result", "id": request_id, "outputs": result if isinstance(result, dict) else {}})
            except Exception as exc:  # noqa: BLE001
                _write({
                    "type": "error",
                    "id": request_id,
                    "message": str(exc),
                    "traceback": traceback.format_exc(limit=8),
                })


if __name__ == "__main__":
    import argparse
    parser = argparse.ArgumentParser()
    parser.add_argument("--manifest", action="store_true")
    parser.add_argument("--serve", action="store_true")
    parser.add_argument("--module", default=None)
    args = parser.parse_args()
    if args.module:
        import importlib
        importlib.import_module(args.module)
    if args.manifest:
        print(json.dumps(definitions(), ensure_ascii=False, indent=2))
    else:
        serve(None)
