"""
@file __main__.py
@author zhangbaohong
@date 2026-12-28
@description python -m aivideo_nodes 入口：加载插件模块并运行 manifest 输出或 NDJSON 桥循环。
@see https://github.com/1241751430/AIVideo.git
"""
from __future__ import annotations

import argparse
import importlib
import json
import sys

from . import definitions, serve


def main() -> int:
    """
    功能：解析 --module/--manifest/--serve 参数：导入插件模块后输出节点清单或进入桥循环。
    @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
    """
    parser = argparse.ArgumentParser(prog="aivideo_nodes")
    parser.add_argument("--module", default=None)
    parser.add_argument("--manifest", action="store_true")
    parser.add_argument("--serve", action="store_true")
    args = parser.parse_args()
    if args.module:
        importlib.import_module(args.module)
    if args.manifest:
        print(json.dumps(definitions(), ensure_ascii=False, indent=2))
        return 0
    serve(None)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
