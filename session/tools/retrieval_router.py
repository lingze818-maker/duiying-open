"""事实题判断。公开层用规则，不接私人意图模型。"""

from __future__ import annotations

import re
from typing import Any

FACT = re.compile(r"记得|查一下|检索|搜索|原文|日志|哪天|什么时候|之前讨论|上次", re.I)
DATE = re.compile(r"\d{4}[-年./]\d{1,2}|\d{1,2}月\d{1,2}")


def is_factual_turn(text: str, *_args: Any, **_kwargs: Any) -> bool:
    return bool(FACT.search(text or "") or DATE.search(text or ""))


def keywords_without_dates(keywords: list[str]) -> list[str]:
    out: list[str] = []
    seen: set[str] = set()
    for word in keywords:
        stripped = DATE.sub("", word).strip(" ，,、")
        for candidate in (stripped, word):
            if len(candidate) >= 2 and candidate not in seen:
                seen.add(candidate)
                out.append(candidate)
    return out[:4]
