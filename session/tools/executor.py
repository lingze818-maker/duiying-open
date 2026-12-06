"""公开会话层只执行压缩工具。其它工具名返回说明，不访问本机。"""

from __future__ import annotations

from typing import Any


async def execute_tool_async(name: str, _arguments: Any = None) -> str:
    return f"未执行：公开会话层没有工具 {name}。"
