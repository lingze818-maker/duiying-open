"""压缩循环用来判断要不要强制调工具。公开层默认不强制。"""

from __future__ import annotations

from typing import Any


def is_factual_turn(*_args: Any, **_kwargs: Any) -> bool:
    return False
