"""公开会话层不把用户句子判成安装或维护操作。"""

from __future__ import annotations

from typing import Any


def is_tool_action_turn(*_args: Any, **_kwargs: Any) -> bool:
    return False


def auto_confirm_install_args(
    _name: str,
    arguments: dict[str, Any],
    *_args: Any,
    **_kwargs: Any,
) -> dict[str, Any]:
    return arguments
