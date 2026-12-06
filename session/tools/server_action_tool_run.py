"""操作类代跑不在这批公开会话层。压缩循环调用时返回空。"""

from __future__ import annotations

from typing import Any


async def server_action_tool_traces(*_args: Any, **_kwargs: Any) -> tuple[list[Any], None]:
    return [], None
