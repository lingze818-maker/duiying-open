"""禁用的人设钩子。

公开会话层不携带人格文件。需要自己的系统提示时，替换 ``persona_blocks``
并让 ``persona_requested`` 按你的规则返回；默认两者都是空的。
"""

from __future__ import annotations

from typing import Any


def persona_blocks() -> list[tuple[str, str]]:
    """返回 (标签, 正文)。默认没有。"""
    return []


def persona_requested(_text: str = "", _dialog: list[dict[str, Any]] | None = None) -> bool:
    """默认恒为假，主 API 路由不会改道。"""
    return False
