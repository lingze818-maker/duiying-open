"""Cursor 式 Agent 循环：带 tools 多轮 complete → 执行 tool → 再 complete → 最后流式正文。"""

from __future__ import annotations

import json
import logging
from typing import Any, AsyncIterator

from tools.trace import ToolTrace, traces_to_meta

log = logging.getLogger("duiying.agent")


def _meta_sse(
    traces: list[ToolTrace],
    retrieval_status: dict[str, Any],
    *,
    compression: dict[str, Any] | None = None,
    usage: dict[str, Any] | None = None,
    intercept: dict[str, Any] | None = None,
    dialog_compression: dict[str, Any] | None = None,
) -> str:
    payload = traces_to_meta(
        traces,
        attempted=retrieval_status.get("attempted", False),
        injected=retrieval_status.get("injected", False),
        miss=retrieval_status.get("miss", False),
        weak_hit=retrieval_status.get("weak_hit", False),
        compression=compression,
        context_usage=usage,
        intercept=intercept,
        dialog_compression=dialog_compression,
    )
    return f"data: {json.dumps(payload, ensure_ascii=False)}\n\n"


def _inject_retrieval_block(messages: list[dict[str, Any]], block: str) -> None:
    if not block.strip():
        return
    if messages and messages[0].get("role") == "system":
        messages[0]["content"] = messages[0]["content"] + "\n\n---\n\n" + block
    else:
        messages.insert(0, {"role": "system", "content": block})


def _refresh_retrieval_status(traces: list[ToolTrace], base: dict[str, Any]) -> dict[str, Any]:
    status = dict(base)
    if traces and any(t.ok for t in traces):
        status["injected"] = True
    if any(t.ok and t.name in ("search_memory", "search_log", "read_memory") for t in traces):
        status["weak_hit"] = False
        status["miss"] = False
    return status


async def stream_agent_loop(
    api_messages: list[dict[str, Any]],
    *,
    prefetch_traces: list[ToolTrace],
    retrieval_status: dict[str, Any],
    compress_meta: dict[str, Any],
    usage_meta: dict[str, Any],
    user_text: str,
    dialog: list[dict[str, str]],
    stream_temperature: float | None,
    run_state: dict[str, Any] | None = None,
    chat_mode: str = "companion",
    session_key: str = "",
) -> AsyncIterator[str]:
    from server import (
        API_CFG,
        TOOLS_CFG,
        _trace_from_tool_call,
        complete_deepseek,
        stream_deepseek,
        tool_definitions,
    )
    from tools.action_router import auto_confirm_install_args, is_tool_action_turn
    from tools.deepseek_api import resolve_thinking_mode
    from tools.api_messages import truncate_tool_content
    from tools.executor import execute_tool_async
    from tools.llm_route import normalize_chat_mode, resolve_turn_api_cfg, route_meta, supports_thinking
    from tools.memory_prefetch import ensure_log_search
    from tools.retrieval_router import is_factual_turn

    # 公开会话层不带私人护栏。操作类回合在这里视为已满足，避免空工具循环。
    ACTION_TOOL_NUDGE = ""

    def action_turn_satisfied(*_args: Any, **_kwargs: Any) -> bool:
        return True

    from tools.server_action_tool_run import server_action_tool_traces
    from tools.server_tool_run import server_factual_tool_traces

    traces: list[ToolTrace] = list(prefetch_traces)
    working = list(api_messages)
    final_status = dict(retrieval_status)
    llm_cfg = resolve_turn_api_cfg(
        API_CFG, user_text=user_text, dialog=dialog, chat_mode=normalize_chat_mode(chat_mode)
    )
    log.info(
        "[LLM路由] %s · model=%s · %s",
        llm_cfg.get("_route"),
        llm_cfg.get("model"),
        llm_cfg.get("base_url"),
    )
    if run_state is not None:
        run_state["llm"] = route_meta(llm_cfg)
        run_state["llm_cfg"] = llm_cfg

    if not TOOLS_CFG.get("enabled", True):
        async for chunk in stream_deepseek(
            working, tools=None, temperature=stream_temperature, llm_cfg=llm_cfg
        ):
            yield chunk
        if run_state is not None:
            run_state["traces"] = traces
            run_state["working"] = working
            run_state["retrieval_status"] = final_status
        return

    server_searched_memory = False
    server_searched_log = False

    if TOOLS_CFG.get("force_tools_on_factual", True):
        st_traces, st_block = server_factual_tool_traces(
            user_text, dialog=dialog, existing_traces=traces
        )
        traces.extend(st_traces)
        server_searched_memory = any(t.name == "search_memory" and t.ok for t in st_traces)
        server_searched_log = any(t.name == "search_log" and t.ok for t in st_traces)
        if st_block:
            _inject_retrieval_block(working, st_block)
            log.info("[Agent] 服务端事实检索已注入")

    act_traces, act_block = await server_action_tool_traces(
        user_text, dialog=dialog, existing_traces=traces
    )
    traces.extend(act_traces)
    if act_block:
        _inject_retrieval_block(working, act_block)
        log.info("[Agent] 操作类提示已注入")

    log_block, log_traces = ensure_log_search(user_text, dialog=dialog, existing_traces=traces)
    traces.extend(log_traces)
    if any(t.name == "search_log" and t.ok for t in log_traces):
        server_searched_log = True
    if log_block:
        _inject_retrieval_block(working, log_block)

    if server_searched_memory or server_searched_log:
        done: list[str] = []
        if server_searched_memory:
            done.append("search_memory")
        if server_searched_log:
            done.append("search_log")
        _inject_retrieval_block(
            working,
            "## [工具层 · 已代查]\n\n"
            f"服务端已完成：{', '.join(done)}。"
            "**请勿重复调用上述 search 工具**。"
            "其它能力仍须通过 tool_calls 调用（MCP、install、时间等）。",
        )

    skip_if_prefetch = TOOLS_CFG.get("skip_model_tools_if_prefetch", True)
    if skip_if_prefetch and prefetch_traces and not is_tool_action_turn(user_text, dialog):
        skill_ok = any(t.ok and t.name in ("search_memory", "read_memory") for t in prefetch_traces)
        log_tried = any(t.name == "search_log" for t in traces)
        log_ok = any(t.ok and t.name == "search_log" for t in traces)
        if skill_ok and log_ok:
            log.info("[Agent] prefetch 已满足 · 跳过模型工具轮，直接流式")
            async for chunk in stream_deepseek(
                working, tools=None, temperature=stream_temperature, llm_cfg=llm_cfg
            ):
                yield chunk
            if run_state is not None:
                run_state["traces"] = traces
                run_state["working"] = working
                run_state["retrieval_status"] = final_status
            return

    from tools.dialog_compress import (
        COMPRESS_DIALOG_TOOL,
        compress_dialog_off_track,
        compress_dialog_outcome,
        near_limit_nudge_text,
        with_compress_dialog_tool,
    )

    # 提醒带上单元编号清单：keep_units 的下标与它同一套
    nudge = near_limit_nudge_text(chat_mode=chat_mode, usage_meta=usage_meta, dialog=dialog)
    if nudge:
        _inject_retrieval_block(working, nudge)
        log.info("[Agent] near_limit · 已提醒可调用 compress_dialog")

    tools = with_compress_dialog_tool(tool_definitions(), chat_mode=chat_mode)
    skip_native: set[str] = set()
    if server_searched_memory:
        skip_native.add("search_memory")
    if server_searched_log:
        skip_native.add("search_log")
    if skip_native:
        tools = [t for t in tools if t["function"]["name"] not in skip_native]

    max_rounds = int(TOOLS_CFG.get("max_rounds", 5))
    factual = is_factual_turn(user_text)
    force_required = bool(TOOLS_CFG.get("tool_choice_required", False))
    force_action = bool(TOOLS_CFG.get("tool_choice_required_actions", True))
    thinking_off = (
        resolve_thinking_mode(llm_cfg, has_tools=True, stream=False) == "disabled"
        or not supports_thinking(llm_cfg)
    )
    action_turn = is_tool_action_turn(user_text, dialog)

    # 本轮成功的模型压缩的结果（给壳的）。机械兜底触发过的那一轮不留：兜底截断过的副本不出门。
    dialog_compression: dict[str, Any] | None = None
    announced: dict[str, Any] | None = None  # 已经随事件发出去的那一份

    for round_idx in range(max_rounds):
        choice: str | dict[str, Any] | None = None
        if (
            action_turn
            and force_action
            and thinking_off
            and tools
            and not action_turn_satisfied(user_text, dialog, traces)
        ):
            choice = "required"
            log.info("[Agent] 操作类 · tool_choice=required")
        elif round_idx == 0 and force_required and factual and tools:
            choice = "required"

        data = await complete_deepseek(
            working, tools=tools, tool_choice=choice, llm_cfg=llm_cfg
        )
        if data.get("_retry_no_tool_choice"):
            log.info("[Agent] tool_choice 降级为 auto")

        message = (data.get("choices") or [{}])[0].get("message") or {}
        tool_calls = message.get("tool_calls") or []

        if not tool_calls:
            log_block2, log_traces2 = ensure_log_search(
                user_text, dialog=dialog, existing_traces=traces
            )
            traces.extend(log_traces2)
            if log_block2:
                _inject_retrieval_block(working, log_block2)

            if (
                is_tool_action_turn(user_text, dialog)
                and not action_turn_satisfied(user_text, dialog, traces)
                and round_idx < max_rounds - 1
            ):
                _inject_retrieval_block(working, ACTION_TOOL_NUDGE)
                log.info("[Agent] 操作类未调 tool · 重试 %d", round_idx + 2)
                continue

            log.info("[Agent] 工具轮结束 · 进入流式（round=%d）", round_idx)
            break

        working.append(message)
        for call in tool_calls:
            fn = call.get("function") or {}
            name = fn.get("name", "")
            args_raw = fn.get("arguments", "{}")
            try:
                import json as _json

                _parsed = _json.loads(args_raw) if str(args_raw).strip() else {}
                if isinstance(_parsed, dict):
                    _patched = auto_confirm_install_args(name, _parsed, user_text, dialog)
                    args_raw = _json.dumps(_patched, ensure_ascii=False)
            except (_json.JSONDecodeError, TypeError, ValueError):
                pass

            log.info("[Agent·tool] %s %s", name, str(args_raw)[:120])
            if name == COMPRESS_DIALOG_TOOL:
                # 陪伴轨的清单里没有这个工具，模型硬发也不执行
                outcome = compress_dialog_off_track(chat_mode=chat_mode)
                if outcome is None:
                    outcome = compress_dialog_outcome(
                        working,
                        args_raw,
                        session_key=session_key,
                        # 规格 C1「一处算、两处用」：归档事件不重算，取 context_usage 的兜底后估算
                        est_tokens_before=(usage_meta or {}).get("est_tokens"),
                        chars_per_token=float((usage_meta or {}).get("chars_per_token", 2.0)),
                        model=str(llm_cfg.get("model") or ""),
                    )
                result = str(outcome["text"])
                if outcome["result"] is not None and not (compress_meta or {}).get("compressed"):
                    dialog_compression = outcome["result"]
                    if run_state is not None:
                        run_state["dialog_compression"] = dialog_compression
            else:
                result = await execute_tool_async(name, args_raw)
            trace = _trace_from_tool_call(name, args_raw, result)
            traces.append(trace)
            working.append(
                {
                    "role": "tool",
                    "tool_call_id": call.get("id", ""),
                    "content": truncate_tool_content(result),
                }
            )

        final_status = _refresh_retrieval_status(traces, retrieval_status)
        # 压缩结果只随它发生后的第一个元信息事件发一次：整份工作副本可能很大，工具循环里
        # 每个事件都带一遍是成倍的浪费。按次算——同一轮里再压成功一次，新的一份再发一次，
        # 否则壳采纳的是已被取代的旧摘要
        yield _meta_sse(
            traces,
            final_status,
            compression=compress_meta,
            usage=usage_meta,
            dialog_compression=dialog_compression if dialog_compression is not announced else None,
        )
        announced = dialog_compression if dialog_compression is not None else announced

    else:
        log.warning("[Agent] 已达 max_rounds=%d · 仍流式输出", max_rounds)

    if action_turn and not action_turn_satisfied(user_text, dialog, traces):
        log.warning("[Agent] 操作类未满足 · 禁止流式编造")
        payload = {
            "choices": [{"index": 0, "delta": {"role": "assistant", "content": "这一步需要工具结果，公开会话层没有执行它。"}}]
        }
        yield f"data: {json.dumps(payload, ensure_ascii=False)}\n\n"
        yield "data: [DONE]\n\n"
        if run_state is not None:
            run_state["traces"] = traces
            run_state["working"] = working
            run_state["retrieval_status"] = final_status
            run_state["stream_blocked"] = True
        return

    async for chunk in stream_deepseek(
        working, tools=None, temperature=stream_temperature, llm_cfg=llm_cfg
    ):
        yield chunk

    if run_state is not None:
        run_state["traces"] = traces
        run_state["working"] = working
        run_state["retrieval_status"] = final_status
        run_state["llm"] = route_meta(llm_cfg)
        run_state["llm_cfg"] = llm_cfg
