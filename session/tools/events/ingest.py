"""事件抽取入口。公开层默认不调用模型，也不带私人语料清洗。"""

from __future__ import annotations

from typing import Any


async def schedule_turn_extract(*_args: Any, **_kwargs: Any) -> None:
    return None


async def flush_pending_extract() -> None:
    return None
