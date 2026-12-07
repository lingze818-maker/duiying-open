"""危险操作确认门控。"""

from __future__ import annotations

import uuid
from dataclasses import dataclass, field
from typing import Any

PENDING: dict[str, "PendingConfirm"] = {}


@dataclass
class PendingConfirm:
    tool_name: str
    arguments: dict[str, Any]
    danger_level: str
    message: str = ""


def needs_confirm(danger_level: str) -> bool:
    return danger_level in ("needs_confirm", "destructive")


def create_pending(
    tool_name: str,
    arguments: dict[str, Any],
    *,
    danger_level: str = "destructive",
    message: str = "",
) -> str:
    token = uuid.uuid4().hex[:12]
    PENDING[token] = PendingConfirm(
        tool_name=tool_name,
        arguments=arguments,
        danger_level=danger_level,
        message=message or f"确认执行 {tool_name}？",
    )
    return token


def pop_confirmed(token: str) -> PendingConfirm | None:
    return PENDING.pop(token, None)


def list_pending() -> dict[str, dict[str, Any]]:
    return {
        k: {
            "tool": v.tool_name,
            "arguments": v.arguments,
            "danger_level": v.danger_level,
            "message": v.message,
        }
        for k, v in PENDING.items()
    }
