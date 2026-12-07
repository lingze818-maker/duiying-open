"""会话检索门控：问候和过短的句子不查记忆库。"""

from __future__ import annotations

import re
from typing import Any

GREETING = re.compile(
    r"^(你好|您好|早上好|下午好|晚上好|早安|晚安|在吗|嗨|hi|hello)[!！。.\s]*$",
    re.I,
)


def filter_prefetch_keywords(keywords: list[str]) -> list[str]:
    skip = {"好累", "困了", "你好", "在吗"}
    out: list[str] = []
    for word in keywords:
        clean = word.strip()
        if clean and clean not in skip:
            out.append(clean)
    return out


def should_prefetch_scope(
    scope: dict[str, Any],
    *,
    chat_mode: str = "companion",
    dev: bool = False,
) -> bool:
    del chat_mode, dev
    latest = (scope.get("latest") or "").strip()
    if not latest or GREETING.match(latest) or len(latest) <= 2:
        return False
    return True
