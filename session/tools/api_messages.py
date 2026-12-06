"""发往 DeepSeek 前的消息整理（减 token、避免无效字段）。"""

from __future__ import annotations

from typing import Any

DEFAULT_MAX_TOOL_CHARS = 6000


def truncate_tool_content(text: str, *, max_chars: int = DEFAULT_MAX_TOOL_CHARS) -> str:
    if len(text) <= max_chars:
        return text
    return text[: max_chars - 32] + "\n\n…（工具结果过长，已截断）"


def sanitize_messages_for_api(
    messages: list[dict[str, Any]],
    *,
    max_tool_chars: int = DEFAULT_MAX_TOOL_CHARS,
) -> list[dict[str, Any]]:
    """去掉 reasoning_content；截断 tool 正文；保留 tool_calls 对。"""
    out: list[dict[str, Any]] = []
    for m in messages:
        clean: dict[str, Any] = {}
        for key, val in m.items():
            if key == "reasoning_content":
                continue
            clean[key] = val
        role = clean.get("role")
        if role == "tool":
            content = clean.get("content") or ""
            if isinstance(content, str):
                clean["content"] = truncate_tool_content(content, max_chars=max_tool_chars)
        if role == "assistant" and clean.get("tool_calls") and not (clean.get("content") or "").strip():
            clean["content"] = None
        out.append(clean)
    return out
