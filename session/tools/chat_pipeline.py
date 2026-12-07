"""同步一轮对话。压缩判定与 /api/chat 共用同一套阈值和循环。"""

from __future__ import annotations

import json
import logging
from typing import Any

from tools.stream_dedupe import collapse_repeated_tail
from tools.trace import ToolTrace

log = logging.getLogger("duiying.pipeline")


def _parse_sse_chunk(chunk: str, assistant_parts: list[str]) -> None:
    if not chunk.startswith("data: ") or "[DONE]" in chunk:
        return
    raw = chunk[6:].strip()
    try:
        payload = json.loads(raw)
    except json.JSONDecodeError:
        return
    if payload.get("duiying_meta"):
        return
    delta = payload.get("choices", [{}])[0].get("delta", {})
    text = delta.get("content") or ""
    if text:
        assistant_parts.append(text)


async def run_chat_turn(
    messages: list[dict[str, str]],
    *,
    chat_mode: str = "companion",
    session_key: str = "",
) -> dict[str, Any]:
    """跑完整一轮，返回最终纯文本 reply 与 meta。"""
    if not messages:
        raise ValueError("messages 不能为空")

    from server import API_CFG, CONTEXT_CFG, compress_context, context_usage, inject_memory
    from tools.agent_loop import stream_agent_loop
    from tools.llm_route import normalize_chat_mode, resolve_turn_api_cfg, route_meta, use_companion_prompt

    mode = normalize_chat_mode(chat_mode)
    user_msg = next((m for m in reversed(messages) if m.get("role") == "user"), None)
    user_text = (user_msg.get("content") or "") if user_msg else ""
    llm_cfg = resolve_turn_api_cfg(API_CFG, user_text=user_text, dialog=messages, chat_mode=mode)
    companion_mode = use_companion_prompt(llm_cfg)
    api_messages, prefetch_traces, retrieval_status = inject_memory(
        messages,
        companion=companion_mode,
        dev=mode == "dev",
    )
    api_messages, compress_info = compress_context(api_messages, CONTEXT_CFG)
    if compress_info.compressed:
        log.info(
            "[上下文压缩] 丢弃 %d 轮 · token %d→%d · 保留最近 %d 轮",
            compress_info.dropped_turns,
            compress_info.est_tokens_before,
            compress_info.est_tokens_after,
            compress_info.kept_recent,
        )
    compress_meta = compress_info.to_dict()
    usage_meta = context_usage(api_messages, CONTEXT_CFG, compression=compress_info)

    assistant_parts: list[str] = []
    final_status = dict(retrieval_status)
    tool_traces = list(prefetch_traces)
    agent_state: dict[str, Any] = {}

    async for chunk in stream_agent_loop(
        api_messages,
        prefetch_traces=prefetch_traces,
        retrieval_status=retrieval_status,
        compress_meta=compress_meta,
        usage_meta=usage_meta,
        user_text=user_text,
        dialog=messages,
        stream_temperature=None,
        run_state=agent_state,
        chat_mode=mode,
        session_key=session_key,
    ):
        if not chunk.startswith("data: ") or "[DONE]" in chunk:
            continue
        raw = chunk[6:].strip()
        try:
            payload = json.loads(raw)
        except json.JSONDecodeError:
            continue
        if payload.get("duiying_meta"):
            meta = payload["duiying_meta"]
            if meta.get("tools"):
                tool_traces = [
                    ToolTrace(
                        name=t.get("name", ""),
                        arguments=t.get("arguments") or {},
                        ok=bool(t.get("ok")),
                        summary=str(t.get("summary") or ""),
                        chars=int(t.get("chars") or 0),
                    )
                    for t in meta["tools"]
                ]
            if meta.get("retrieval"):
                final_status.update(meta["retrieval"])
        else:
            _parse_sse_chunk(chunk, assistant_parts)

    if agent_state.get("traces"):
        tool_traces = agent_state["traces"]
    if agent_state.get("retrieval_status"):
        final_status = agent_state["retrieval_status"]

    reply = collapse_repeated_tail("".join(assistant_parts))
    meta: dict[str, Any] = {
        "retrieval": final_status,
        "compression": compress_meta,
        "context_usage": usage_meta,
        "llm": agent_state.get("llm") or route_meta(llm_cfg),
        "tools": [
            {"name": t.name, "ok": t.ok, "summary": t.summary, "chars": t.chars}
            for t in tool_traces
        ],
    }
    if agent_state.get("dialog_compression"):
        meta["dialog_compression"] = agent_state["dialog_compression"]
    return {"reply": reply or "", "meta": meta}
