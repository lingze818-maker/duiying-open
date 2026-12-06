"""对影会话服务：对话压缩、采纳回带，以及仓库根目录的记忆检索。"""

from __future__ import annotations

import asyncio
import json
import logging
import os
from pathlib import Path
from typing import Any, AsyncIterator, Literal

import yaml
from dotenv import load_dotenv
from fastapi import FastAPI, HTTPException
from fastapi.responses import HTMLResponse, Response, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from tools.agent_loop import stream_agent_loop
from tools.api_messages import sanitize_messages_for_api
from tools.companion_hook import persona_blocks
from tools.context_compress import (
    compress_context,
    context_usage,
    resolve_nudge_threshold,
    threshold_error,
)
from tools.deepseek_api import apply_repetition_penalties, apply_thinking, resolve_temperature, resolve_thinking_mode
from tools.llm_route import (
    can_fallback_from_cfg,
    companion_block,
    companion_enabled,
    is_rate_limit_body,
    normalize_chat_mode,
    primary_api_cfg,
    resolve_api_key,
    resolve_turn_api_cfg,
    route_meta,
    use_companion_prompt,
    zhipu_api_key,
)
from tools.net_env import apply_bypass_env, create_api_client
from tools.index_roots import skill_index_roots
from tools.open_surface import load_open_surface_cfg, prefetch_open_surface
from tools.retrieval.local_fts import search_local
from tools.trace import ToolTrace, traces_to_meta

ROOT = Path(__file__).resolve().parent
STATIC = ROOT / "static"

load_dotenv(ROOT / ".env", override=True)

ENTERPRISE_PREAMBLE = (
    "你是对影的企业会话助手。根据当前对话和检索到的记忆路标回答。"
    "路标只是线索；没有检索到的内容不要说成事实。"
)


def load_config() -> dict[str, Any]:
    for name in ("config.yaml", "config.example.yaml"):
        path = ROOT / name
        if not path.is_file():
            continue
        with path.open(encoding="utf-8") as handle:
            return yaml.safe_load(handle) or {}
    return {}


CONFIG = load_config()
NETWORK_CFG = CONFIG.get("network") or {}
apply_bypass_env(NETWORK_CFG if isinstance(NETWORK_CFG, dict) else {})
API_CFG = CONFIG.get("api") or {}
SERVER_CFG = CONFIG.get("server") or {}
TOOLS_CFG = CONFIG.get("tools") or {}
CONTEXT_CFG = CONFIG.get("context") or {}

_threshold_problem = threshold_error(CONTEXT_CFG)
if _threshold_problem:
    raise SystemExit(_threshold_problem)
_NUDGE_THRESHOLD, _NUDGE_DERIVED = resolve_nudge_threshold(CONTEXT_CFG)

logging.basicConfig(level=logging.INFO, format="%(message)s")
log = logging.getLogger("duiying.session")
if _NUDGE_DERIVED:
    log.warning(
        "[上下文] 未配置提醒线，默认 0.80 不低于兜底线（%s）：提醒线按兜底线的九成取 %s",
        CONTEXT_CFG.get("compress_threshold"),
        _NUDGE_THRESHOLD,
    )

app = FastAPI(title="对影会话", version="0.1.0")
app.mount("/static", StaticFiles(directory=str(STATIC)), name="static")


class ChatMessage(BaseModel):
    role: str
    content: str | None = None


class ChatRequest(BaseModel):
    messages: list[ChatMessage] = Field(default_factory=list)
    stream: bool = True
    strict_guard: bool = False
    sidecar_retry: bool = False
    skip_memory: bool = False
    mode: Literal["companion", "dev"] = "dev"
    session_key: str = ""
    carried_digest: str = ""


def api_key(llm_cfg: dict[str, Any] | None = None) -> str:
    cfg = llm_cfg or API_CFG
    key = resolve_api_key(cfg)
    if key:
        return key
    raise HTTPException(
        status_code=503,
        detail="未配置 DEEPSEEK_API_KEY。请复制 .env.example 为 .env 并填入 Key。",
    )


def tool_definitions() -> list[dict[str, Any]]:
    return []


def _trace_from_tool_call(name: str, args_raw: str, result: str) -> ToolTrace:
    try:
        args = json.loads(args_raw) if str(args_raw).strip() else {}
    except json.JSONDecodeError:
        args = {"raw": str(args_raw)[:80]}
    if not isinstance(args, dict):
        args = {"value": args}
    ok = not str(result).startswith("错误")
    summary = "压缩对话" if name == "compress_dialog" else name
    return ToolTrace(name=name, arguments=args, ok=ok, summary=summary, chars=len(result))


def inject_memory(
    messages: list[dict[str, str]],
    *,
    companion: bool = False,
    dev: bool = False,
) -> tuple[list[dict[str, Any]], list[ToolTrace], dict[str, Any]]:
    """企业前缀 + 可选的仓库引擎路标。不读取人格文件。"""
    del companion
    dialog = [dict(m) for m in messages if m.get("role") != "system"]
    parts = [ENTERPRISE_PREAMBLE]
    extra = persona_blocks()
    if extra:
        parts.append("\n\n".join(f"## [{label}]\n\n{body}" for label, body in extra))
    traces: list[ToolTrace] = []
    retrieval: dict[str, Any] = {
        "attempted": False,
        "injected": False,
        "miss": False,
        "weak_hit": False,
        "context": "",
    }
    if dialog and skill_index_roots():
        memory_text, memory_ok = search_local(str(dialog[-1].get("content") or "")[:80])
        if memory_ok:
            parts.append(memory_text)
            retrieval["attempted"] = True
            retrieval["injected"] = True
    block, surface_traces = prefetch_open_surface(
        dialog=dialog,
        chat_mode="dev" if dev else "companion",
    )
    traces.extend(surface_traces)
    if surface_traces:
        retrieval["attempted"] = True
    if block and "本通道未就绪" not in block:
        parts.append(block)
        retrieval["injected"] = True
        retrieval["context"] = block[:12000]
    elif surface_traces and not retrieval["injected"]:
        retrieval["miss"] = True
    return [{"role": "system", "content": "\n\n---\n\n".join(parts)}, *dialog], traces, retrieval


def _context_limits() -> dict[str, Any]:
    max_tokens = int(CONTEXT_CFG.get("max_tokens", 120_000))
    threshold = float(CONTEXT_CFG.get("compress_threshold", 0.85))
    nudge_threshold, _derived = resolve_nudge_threshold(CONTEXT_CFG)
    return {
        "enabled": CONTEXT_CFG.get("enabled", True),
        "max_tokens": max_tokens,
        "model_max_tokens": int(CONTEXT_CFG.get("model_max_tokens", 1_000_000)),
        "compress_threshold": threshold,
        "budget_limit": int(max_tokens * threshold),
        "nudge_threshold": nudge_threshold,
        "nudge_limit": int(max_tokens * nudge_threshold),
        "keep_recent": int(CONTEXT_CFG.get("keep_recent", 3)),
    }


def friendly_api_error(raw: str) -> str:
    lower = raw.lower()
    if "authentication" in lower or ("invalid" in lower and "api key" in lower):
        return "API Key 无效。请检查 .env 里的 DEEPSEEK_API_KEY，改完后重启会话服务。"
    if "insufficient" in lower or "balance" in lower:
        return "模型账户余额不足，请充值后再试"
    if "maximum context" in lower or "context length" in lower or "too long" in lower:
        return "上下文过长，请清空对话后重试，或缩短问题"
    if "429" in lower or "rate limit" in lower or "频率" in raw:
        return "模型限流，稍等再试"
    if len(raw) > 200:
        return raw[:200] + "…"
    return raw


def chat_payload(
    messages: list[dict[str, Any]],
    *,
    stream: bool,
    tools: list[dict[str, Any]] | None = None,
    temperature: float | None = None,
    tool_choice: str | dict[str, Any] | None = None,
    api_cfg: dict[str, Any] | None = None,
) -> dict[str, Any]:
    from tools.llm_route import supports_thinking

    cfg = api_cfg or API_CFG
    has_tools = bool(tools)
    payload: dict[str, Any] = {
        "model": cfg.get("model", "deepseek-chat"),
        "messages": sanitize_messages_for_api(messages),
        "stream": stream,
    }
    temp = resolve_temperature(cfg, has_tools=has_tools, override=temperature)
    if temp is not None:
        payload["temperature"] = temp
    thinking_mode = resolve_thinking_mode(cfg, has_tools=has_tools, stream=stream)
    if supports_thinking(cfg):
        apply_thinking(payload, thinking_mode)
        apply_repetition_penalties(payload, cfg, thinking_mode)
    else:
        apply_repetition_penalties(payload, cfg, "disabled")
    if tools:
        payload["tools"] = tools
        if tool_choice is not None:
            payload["tool_choice"] = tool_choice
    return payload


async def complete_deepseek(
    messages: list[dict[str, Any]],
    *,
    tools: list[dict[str, Any]] | None = None,
    tool_choice: str | dict[str, Any] | None = None,
    llm_cfg: dict[str, Any] | None = None,
    _rate_limit_fallback: bool = False,
) -> dict[str, Any]:
    cfg = llm_cfg or API_CFG
    base_url = str(cfg.get("base_url", "https://api.deepseek.com")).rstrip("/")
    headers = {"Authorization": f"Bearer {api_key(cfg)}", "Content-Type": "application/json"}
    async with create_api_client(NETWORK_CFG, timeout=120.0) as client:
        resp = await client.post(
            f"{base_url}/chat/completions",
            headers=headers,
            json=chat_payload(messages, stream=False, tools=tools, tool_choice=tool_choice, api_cfg=cfg),
        )
        if resp.status_code >= 400:
            body = resp.text
            if (
                not _rate_limit_fallback
                and is_rate_limit_body(body)
                and can_fallback_from_cfg(cfg, API_CFG)
            ):
                fb = primary_api_cfg(API_CFG)
                data = await complete_deepseek(
                    messages,
                    tools=tools,
                    tool_choice=tool_choice,
                    llm_cfg=fb,
                    _rate_limit_fallback=True,
                )
                data["_llm_fallback"] = route_meta(fb)
                return data
            if tool_choice == "required" and "thinking mode" in body.lower():
                resp2 = await client.post(
                    f"{base_url}/chat/completions",
                    headers=headers,
                    json=chat_payload(messages, stream=False, tools=tools, tool_choice=None, api_cfg=cfg),
                )
                if resp2.status_code < 400:
                    data = resp2.json()
                    data["_retry_no_tool_choice"] = True
                    return data
            raise HTTPException(status_code=502, detail=friendly_api_error(body))
        return resp.json()


async def stream_deepseek(
    messages: list[dict[str, Any]],
    *,
    tools: list[dict[str, Any]] | None = None,
    temperature: float | None = None,
    llm_cfg: dict[str, Any] | None = None,
    _rate_limit_fallback: bool = False,
) -> AsyncIterator[str]:
    cfg = llm_cfg or API_CFG
    base_url = str(cfg.get("base_url", "https://api.deepseek.com")).rstrip("/")
    delays = cfg.get("retry_delays", API_CFG.get("retry_delays", [1, 2, 4]))
    max_retries = int(cfg.get("max_retries", API_CFG.get("max_retries", 3)))
    headers = {"Authorization": f"Bearer {api_key(cfg)}", "Content-Type": "application/json"}
    label = cfg.get("_provider_label") or cfg.get("provider") or "llm"
    last_error = "unknown"
    for attempt in range(max_retries):
        try:
            async with create_api_client(NETWORK_CFG, timeout=120.0) as client:
                async with client.stream(
                    "POST",
                    f"{base_url}/chat/completions",
                    headers=headers,
                    json=chat_payload(
                        messages, stream=True, tools=tools, temperature=temperature, api_cfg=cfg
                    ),
                ) as resp:
                    if resp.status_code >= 400:
                        body = await resp.aread()
                        last_error = body.decode("utf-8", errors="replace")
                        if (
                            not _rate_limit_fallback
                            and is_rate_limit_body(last_error)
                            and can_fallback_from_cfg(cfg, API_CFG)
                        ):
                            fb = primary_api_cfg(API_CFG)
                            meta = {"duiying_meta": {"llm": route_meta(fb), "llm_fallback": {"reason": "rate_limit"}}}
                            yield f"data: {json.dumps(meta, ensure_ascii=False)}\n\n"
                            async for chunk in stream_deepseek(
                                messages,
                                tools=tools,
                                temperature=temperature,
                                llm_cfg=fb,
                                _rate_limit_fallback=True,
                            ):
                                yield chunk
                            return
                        raise HTTPException(status_code=502, detail=friendly_api_error(last_error))
                    async for line in resp.aiter_lines():
                        if not line or not line.startswith("data: "):
                            continue
                        data = line[6:].strip()
                        if data == "[DONE]":
                            yield "data: [DONE]\n\n"
                            return
                        yield f"data: {data}\n\n"
                    return
        except HTTPException:
            raise
        except Exception as exc:  # noqa: BLE001
            last_error = str(exc)
            if attempt < max_retries - 1:
                await asyncio.sleep(delays[min(attempt, len(delays) - 1)])
    raise HTTPException(status_code=502, detail=f"{label} 请求失败: {last_error}")


def _meta_event(
    traces: list[ToolTrace],
    status: dict[str, Any],
    compression: dict[str, Any] | None = None,
    usage: dict[str, Any] | None = None,
) -> str:
    payload = traces_to_meta(
        traces,
        attempted=status.get("attempted", False),
        injected=status.get("injected", False),
        miss=status.get("miss", False),
        weak_hit=status.get("weak_hit", False),
        compression=compression,
        context_usage=usage,
    )
    return f"data: {json.dumps(payload, ensure_ascii=False)}\n\n"


@app.get("/favicon.ico", include_in_schema=False)
async def favicon() -> Response:
    return Response(status_code=204)


@app.get("/")
async def index() -> HTMLResponse:
    html = (STATIC / "index.html").read_text(encoding="utf-8")
    return HTMLResponse(html, headers={"Cache-Control": "no-cache"})


@app.get("/api/health")
async def health() -> dict[str, Any]:
    from tools.events.config import events_enabled
    from tools.mcp.config import mcp_enabled
    from tools.verbatim_sources import verbatim_enabled

    surface = load_open_surface_cfg()
    companion = companion_block(API_CFG)
    return {
        "ok": True,
        "name": "对影会话",
        "api_configured": bool(os.getenv("DEEPSEEK_API_KEY", "").strip()),
        "model": API_CFG.get("model", "deepseek-chat"),
        "companion": {"enabled": companion_enabled(API_CFG), "model": companion.get("model")},
        "zhipu_configured": bool(zhipu_api_key()),
        "persona_blocks": [label for label, _body in persona_blocks()],
        "open_surface": {"enabled": bool(surface.get("enabled")), "roots": len(surface.get("roots") or [])},
        "context_compress": _context_limits(),
        "tools_enabled": TOOLS_CFG.get("enabled", True),
        "events_enabled": events_enabled(),
        "mcp_enabled": mcp_enabled(),
        "verbatim_enabled": verbatim_enabled(),
        "im_enabled": bool((CONFIG.get("im") or {}).get("enabled", False)),
    }


@app.post("/api/chat")
async def chat(req: ChatRequest):
    if not req.messages:
        raise HTTPException(status_code=400, detail="messages 不能为空")
    if not req.stream:
        raise HTTPException(status_code=400, detail="当前仅支持 stream=true")

    messages = [{"role": m.role, "content": m.content or ""} for m in req.messages if m.role != "host"]
    if not messages:
        raise HTTPException(status_code=400, detail="messages 不能为空")
    user_msg = next((m for m in reversed(messages) if m["role"] == "user"), None)
    user_text = (user_msg.get("content") or "") if user_msg else ""
    chat_mode = normalize_chat_mode(req.mode)
    llm_cfg = resolve_turn_api_cfg(API_CFG, user_text=user_text, dialog=messages, chat_mode=chat_mode)
    companion_mode = use_companion_prompt(llm_cfg)
    api_messages, prefetch_traces, retrieval_status = inject_memory(
        messages,
        companion=companion_mode,
        dev=chat_mode == "dev",
    )
    if chat_mode == "dev" and req.carried_digest:
        from tools.dialog_compress import attach_carried_digest

        api_messages = attach_carried_digest(api_messages, req.carried_digest)
    api_messages, compress_info = compress_context(api_messages, CONTEXT_CFG)
    compress_meta = compress_info.to_dict()
    usage_meta = context_usage(api_messages, CONTEXT_CFG, compression=compress_info)

    async def event_generator() -> AsyncIterator[str]:
        yield _meta_event(prefetch_traces, retrieval_status, compress_meta, usage_meta)
        try:
            async for chunk in stream_agent_loop(
                api_messages,
                prefetch_traces=prefetch_traces,
                retrieval_status=retrieval_status,
                compress_meta=compress_meta,
                usage_meta=usage_meta,
                user_text=user_text,
                dialog=messages,
                stream_temperature=None,
                chat_mode=chat_mode,
                session_key=req.session_key,
            ):
                yield chunk
        except HTTPException as exc:
            err = json.dumps({"error": exc.detail}, ensure_ascii=False)
            yield f"data: {err}\n\n"
        except Exception as exc:  # noqa: BLE001
            err = json.dumps({"error": str(exc)}, ensure_ascii=False)
            yield f"data: {err}\n\n"
        yield _meta_event(prefetch_traces, retrieval_status, compress_meta, usage_meta)

    return StreamingResponse(
        event_generator(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


if __name__ == "__main__":
    import uvicorn

    host = SERVER_CFG.get("host", "127.0.0.1")
    port = int(SERVER_CFG.get("port", 8765))
    uvicorn.run("server:app", host=host, port=port, reload=False)
