"""操作类代跑。默认不执行。"""

from __future__ import annotations

from typing import Any

from tools.action_router import is_tool_action_turn
from tools.trace import ToolTrace


async def server_action_tool_traces(
    user_text: str,
    *,
    dialog: list[dict[str, Any]] | None = None,
    existing_traces: list[ToolTrace] | None = None,
) -> tuple[list[ToolTrace], str | None]:
    del existing_traces
    if not is_tool_action_turn(user_text, dialog):
        return [], None
    trace = ToolTrace(
        name="action_gate",
        arguments={"text": user_text[:80]},
        ok=False,
        summary="操作类请求已识别，但公开会话层默认不代跑",
        chars=0,
    )
    return [trace], "需要在配置里打开 tools.toolbox_enabled，并由调用方 confirm 之后才会执行。"
