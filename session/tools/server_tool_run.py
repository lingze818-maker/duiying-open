"""事实题服务端强制工具执行（不依赖 model tool_choice=required）。"""

from __future__ import annotations

from typing import Any

from tools.executor import execute_native_tool
from tools.memory_prefetch import _scope_from_dialog, _trace_summary
from tools.retrieval_context import keywords_for_scope
from tools.retrieval_router import is_factual_turn, keywords_without_dates
from tools.trace import ToolTrace
from tools.verbatim_sources import verbatim_enabled


def server_factual_tool_traces(
    user_text: str,
    *,
    dialog: list[dict[str, Any]] | None = None,
    existing_traces: list[ToolTrace] | None = None,
) -> tuple[list[ToolTrace], str | None]:
    """事实题且尚无模型/服务端工具结果时，强制 search_memory + search_log。"""
    if not is_factual_turn(user_text):
        return [], None
    existing = existing_traces or []
    if any(t.name in ("search_memory", "search_log") and t.ok for t in existing):
        return [], None

    scope = _scope_from_dialog(dialog, user_text)
    keywords = keywords_for_scope(scope)
    ctx = f"（含上文 {len(scope.get('prior_turns') or [])} 轮 · 服务端强制）"
    new_traces: list[ToolTrace] = []
    blocks: list[str] = []

    if not any(t.name == "search_memory" for t in existing):
        for q in keywords[:2]:
            args = {"query": q}
            result = execute_native_tool("search_memory", args)
            ok = "未在记忆库" not in result and not result.startswith("错误")
            new_traces.append(
                ToolTrace(
                    name="search_memory",
                    arguments=args,
                    ok=ok,
                    summary=_trace_summary("search_memory", args, result, ctx),
                    chars=len(result),
                )
            )
            if ok:
                blocks.append(f"### search_memory · {q}\n\n{result}")
                break

    if verbatim_enabled() and not any(t.name == "search_log" for t in existing + new_traces):
        queries = list(keywords[:2])
        for alt in keywords_without_dates(keywords):
            if alt not in queries:
                queries.append(alt)
        for q in queries[:3]:
            args = {"query": q}
            result = execute_native_tool("search_log", args)
            ok = "未在逐字库" not in result and not result.startswith("错误")
            new_traces.append(
                ToolTrace(
                    name="search_log",
                    arguments=args,
                    ok=ok,
                    summary=_trace_summary("search_log", args, result, ctx),
                    chars=len(result),
                )
            )
            if ok:
                blocks.append(f"### search_log · {q}\n\n{result}")
                break

    if not blocks:
        return new_traces, None
    body = (
        "## [服务端强制工具 · 事实题]\n\n"
        "（DeepSeek 思考模式不支持 tool_choice=required；系统已代查 memory+log，"
        "**请仅依据下列 tool 结果作答**）\n\n"
        + "\n\n---\n\n".join(blocks)
    )
    return new_traces, body
