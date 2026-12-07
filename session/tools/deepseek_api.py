"""DeepSeek V4 API 参数（思考模式与 tool 兼容）。"""

from __future__ import annotations

from typing import Any


def resolve_thinking_mode(
    api_cfg: dict[str, Any],
    *,
    has_tools: bool,
    stream: bool,
) -> str:
    """
    V4-Flash 默认 thinking=enabled，易在 reasoning 里「表演调工具」而不发 tool_calls。
    有 tools 时默认 disabled；流式回复跟随 api.thinking（默认 disabled）。
    """
    default = str(api_cfg.get("thinking", "disabled")).lower()
    if default not in ("enabled", "disabled"):
        default = "disabled"
    if has_tools:
        tool_mode = str(api_cfg.get("tool_thinking", "disabled")).lower()
        return tool_mode if tool_mode in ("enabled", "disabled") else "disabled"
    if stream:
        stream_mode = api_cfg.get("stream_thinking")
        if stream_mode is not None:
            s = str(stream_mode).lower()
            if s in ("enabled", "disabled"):
                return s
    return default


def apply_thinking(payload: dict[str, Any], mode: str) -> None:
    if mode in ("enabled", "disabled"):
        payload["thinking"] = {"type": mode}


def resolve_temperature(
    api_cfg: dict[str, Any],
    *,
    has_tools: bool,
    override: float | None,
) -> float | None:
    if override is not None:
        return override
    if has_tools and api_cfg.get("tool_temperature") is not None:
        return float(api_cfg["tool_temperature"])
    if api_cfg.get("temperature") is not None:
        return float(api_cfg["temperature"])
    return None


def apply_repetition_penalties(
    payload: dict[str, Any],
    api_cfg: dict[str, Any],
    thinking_mode: str,
) -> None:
    """thinking 关闭时 DeepSeek 才生效；减轻日常长描写 loop。"""
    if thinking_mode != "disabled":
        return
    if api_cfg.get("frequency_penalty") is not None:
        payload["frequency_penalty"] = float(api_cfg["frequency_penalty"])
    if api_cfg.get("presence_penalty") is not None:
        payload["presence_penalty"] = float(api_cfg["presence_penalty"])
