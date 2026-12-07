"""把多条检索通道的文本并成一块，不去重正文。"""

from __future__ import annotations


def merge_channel_blocks(*blocks: str | None, limit: int = 4000) -> str:
    parts = [block.strip() for block in blocks if block and block.strip()]
    text = "\n\n---\n\n".join(parts)
    if len(text) <= limit:
        return text
    return text[: limit - 1].rstrip() + "…"
