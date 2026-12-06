"""开发轨的文件预取。文件索引默认关闭。"""

from __future__ import annotations

from typing import Any

from tools.code_router import extract_code_queries, should_prefetch_files
from tools.retrieval.files_fts import files_index_enabled, search_files_db
from tools.trace import ToolTrace


def files_prefetch_enabled() -> bool:
    return files_index_enabled()


def prefetch_files(
    *,
    dialog: list[dict[str, Any]] | None = None,
    max_chars: int = 3500,
    max_hits: int = 6,
) -> tuple[str | None, list[ToolTrace]]:
    del max_chars
    if not files_prefetch_enabled():
        return None, []
    text = ""
    for message in reversed(dialog or []):
        if message.get("role") == "user":
            text = str(message.get("content") or "")
            break
    if not should_prefetch_files(text):
        return None, []
    query = " ".join(extract_code_queries(text)) or text[:40]
    block, ok = search_files_db(query, max_hits=max_hits)
    trace = ToolTrace(name="search_files", arguments={"query": query}, ok=ok, summary=query, chars=len(block))
    return (block if ok else None), [trace]
