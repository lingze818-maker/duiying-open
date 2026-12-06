"""上下文压缩 + 防遗忘注入。"""

from __future__ import annotations

from typing import Any

from memory.manager import anti_forgetting_blocks
from tools.context_compress import CompressionInfo, compress_context, context_usage, estimate_tokens


def compress_with_memory(
    messages: list[dict[str, Any]],
    cfg: dict[str, Any] | None = None,
    memory_cfg: dict[str, Any] | None = None,
) -> tuple[list[dict[str, Any]], CompressionInfo]:
    compressed, info = compress_context(messages, cfg)
    if not info.compressed:
        return compressed, info

    blocks = anti_forgetting_blocks(memory_cfg)
    if not blocks:
        return compressed, info

    inject = "\n\n---\n\n".join(f"## [{label}]\n\n{body}" for label, body in blocks)
    prefix = (
        "## [防遗忘 · 压缩后仍保留]\n\n"
        "以下身份与感受信息在压缩后仍有效，请优先依据。\n\n"
        + inject
    )

    systems = [m for m in compressed if m.get("role") == "system"]
    rest = [m for m in compressed if m.get("role") != "system"]
    if systems:
        merged = dict(systems[0])
        merged["content"] = (systems[0].get("content") or "") + "\n\n---\n\n" + prefix
        for extra in systems[1:]:
            merged["content"] += "\n\n---\n\n" + (extra.get("content") or "")
        return [merged, *rest], info
    return [{"role": "system", "content": prefix}, *rest], info


__all__ = [
    "CompressionInfo",
    "compress_with_memory",
    "context_usage",
    "estimate_tokens",
]
