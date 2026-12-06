"""私人逐字检索不在公开会话层。保留函数名，供压缩循环调用时返回空。"""

from __future__ import annotations

from typing import Any


def ensure_log_search(*_args: Any, **_kwargs: Any) -> tuple[None, list[Any]]:
    return None, []
