"""指数退避重试。"""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable
from typing import TypeVar

T = TypeVar("T")


async def retry_async(
    fn: Callable[[], Awaitable[T]],
    *,
    max_retries: int = 3,
    delays: list[float] | None = None,
    on_error: Callable[[Exception, int], None] | None = None,
) -> T:
    delays = delays or [1, 2, 4]
    last_exc: Exception | None = None
    for attempt in range(max_retries):
        try:
            return await fn()
        except Exception as exc:  # noqa: BLE001
            last_exc = exc
            if on_error:
                on_error(exc, attempt)
            if attempt < max_retries - 1:
                await asyncio.sleep(delays[min(attempt, len(delays) - 1)])
    assert last_exc is not None
    raise last_exc
