"""事实代查不在这批公开会话层。压缩循环调用时返回空。"""

from __future__ import annotations

from typing import Any


def server_factual_tool_traces(*_args: Any, **_kwargs: Any) -> tuple[list[Any], None]:
    return [], None
