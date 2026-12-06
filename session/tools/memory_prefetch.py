"""日志预取。逐字通道默认关闭。"""

from __future__ import annotations

from typing import Any

from tools.retrieval.log_fts import search_log
from tools.retrieval_context import build_retrieval_scope, keywords_for_scope
from tools.trace import ToolTrace
from tools.verbatim_sources import verbatim_enabled


def _scope_from_dialog(dialog: list[dict[str, Any]] | None, user_text: str) -> dict[str, Any]:
    messages = list(dialog or [])
    if user_text and not any(m.get("role") == "user" and m.get("content") == user_text for m in messages[-1:]):
        messages = [*messages, {"role": "user", "content": user_text}]
    return build_retrieval_scope(messages)


def _trace_summary(name: str, args: dict[str, Any], result: str, ctx: str) -> str:
    ok = not str(result).startswith("错误") and "未在" not in result
    query = args.get("query", "")
    return f"{name}「{query}」→ {'有' if ok else '无'} {ctx}".strip()


def ensure_log_search(
    user_text: str,
    *,
    dialog: list[dict[str, Any]] | None = None,
    existing_traces: list[ToolTrace] | None = None,
) -> tuple[str | None, list[ToolTrace]]:
    if not verbatim_enabled():
        return None, []
    if any(trace.name == "search_log" for trace in existing_traces or []):
        return None, []
    scope = _scope_from_dialog(dialog, user_text)
    keywords = keywords_for_scope(scope) or [user_text[:40]]
    query = keywords[0]
    text, ok = search_log(query)
    trace = ToolTrace(
        name="search_log",
        arguments={"query": query},
        ok=ok,
        summary=_trace_summary("search_log", {"query": query}, text, ""),
        chars=len(text),
    )
    if not ok:
        return None, [trace]
    return text, [trace]
