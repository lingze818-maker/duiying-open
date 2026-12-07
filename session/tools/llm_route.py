"""本轮模型路由。公开会话层默认走主 API；companion.enabled 默认关闭。"""

from __future__ import annotations

import os
from typing import Any

CHAT_MODE_COMPANION = "companion"
CHAT_MODE_DEV = "dev"


def normalize_chat_mode(mode: str | None) -> str:
    raw = str(mode or CHAT_MODE_COMPANION).strip().lower()
    if raw in (CHAT_MODE_DEV, "development", "code"):
        return CHAT_MODE_DEV
    return CHAT_MODE_COMPANION


def companion_block(api_cfg: dict[str, Any]) -> dict[str, Any]:
    raw = api_cfg.get("companion") or {}
    return raw if isinstance(raw, dict) else {}


def companion_enabled(api_cfg: dict[str, Any]) -> bool:
    return bool(companion_block(api_cfg).get("enabled"))


def zhipu_api_key() -> str:
    return (
        os.getenv("ZHIPU_API_KEY")
        or os.getenv("ZHIPUAI_API_KEY")
        or ""
    ).strip()


def deepseek_api_key() -> str:
    return os.getenv("DEEPSEEK_API_KEY", "").strip()


def is_zhipu_cfg(cfg: dict[str, Any]) -> bool:
    provider = str(cfg.get("provider", "")).lower()
    base = str(cfg.get("base_url", "")).lower()
    return provider in ("zhipu", "glm") or "bigmodel.cn" in base


def is_deepseek_cfg(cfg: dict[str, Any]) -> bool:
    provider = str(cfg.get("provider", "deepseek")).lower()
    base = str(cfg.get("base_url", "")).lower()
    if is_zhipu_cfg(cfg):
        return False
    return provider == "deepseek" or "deepseek.com" in base or not provider


def supports_thinking(cfg: dict[str, Any]) -> bool:
    """DeepSeek V4 / 智谱 GLM-4.7 等支持 thinking 字段；须显式 disabled 才出正文。"""
    return is_deepseek_cfg(cfg) or is_zhipu_cfg(cfg)


def resolve_api_key(cfg: dict[str, Any]) -> str:
    if is_zhipu_cfg(cfg):
        return zhipu_api_key()
    return deepseek_api_key()


def resolve_turn_api_cfg(
    api_cfg: dict[str, Any],
    *,
    user_text: str = "",
    dialog: list[dict[str, Any]] | None = None,
    chat_mode: str = CHAT_MODE_COMPANION,
) -> dict[str, Any]:
    """
    返回本轮实际使用的 api 配置副本。

    - chat_mode=dev → 始终主 API
    - companion.enabled=false → 始终主 API
    - 人设钩子（默认关闭，恒为假）→ 仍走主 API
    - 日常且 companion.enabled 并已配第二提供方 Key → companion 配置
    - 日常但没有第二提供方 Key → 回落主 API
    """
    primary = dict(api_cfg)
    primary["_route"] = "primary"
    primary["_provider_label"] = str(primary.get("provider", "deepseek"))
    primary["_chat_mode"] = normalize_chat_mode(chat_mode)

    mode = normalize_chat_mode(chat_mode)
    if mode == CHAT_MODE_DEV:
        out = dict(api_cfg)
        out["_route"] = "dev"
        out["_provider_label"] = str(out.get("provider", "deepseek"))
        out["_chat_mode"] = CHAT_MODE_DEV
        return out

    companion = companion_block(api_cfg)
    if not companion.get("enabled"):
        primary["_chat_mode"] = CHAT_MODE_COMPANION
        return primary

    from tools.companion_hook import persona_requested

    if persona_requested(user_text or "", dialog):
        # 公开树只留禁用钩子。钩子为真时仍走主 API，不注入人设文件。
        out = dict(api_cfg)
        out["_route"] = "persona_hook_primary"
        out["_provider_label"] = str(out.get("provider", "deepseek"))
        out["_chat_mode"] = CHAT_MODE_COMPANION
        return out

    if not zhipu_api_key():
        out = dict(api_cfg)
        out["_route"] = "fallback_no_zhipu_key"
        out["_provider_label"] = str(out.get("provider", "deepseek"))
        out["_chat_mode"] = CHAT_MODE_COMPANION
        return out

    merged = dict(api_cfg)
    for key, value in companion.items():
        if key == "enabled":
            continue
        merged[key] = value
    merged["_route"] = "companion"
    merged["_provider_label"] = str(companion.get("provider", "zhipu"))
    merged["_chat_mode"] = CHAT_MODE_COMPANION
    return merged


def use_companion_prompt(llm_cfg: dict[str, Any]) -> bool:
    """GLM 日常陪伴轮：system 用人设优先版 prompt。"""
    return (
        normalize_chat_mode(llm_cfg.get("_chat_mode")) == CHAT_MODE_COMPANION
        and str(llm_cfg.get("_route") or "") == "companion"
    )


def use_dev_prompt(llm_cfg: dict[str, Any]) -> bool:
    return normalize_chat_mode(llm_cfg.get("_chat_mode")) == CHAT_MODE_DEV


def route_meta(cfg: dict[str, Any]) -> dict[str, Any]:
    return {
        "route": cfg.get("_route", "primary"),
        "provider": cfg.get("_provider_label") or cfg.get("provider"),
        "model": cfg.get("model"),
        "base_url": cfg.get("base_url"),
        "chat_mode": normalize_chat_mode(cfg.get("_chat_mode")),
    }


def companion_fallback_enabled(api_cfg: dict[str, Any]) -> bool:
    """GLM 1305/429 时是否本轮回退 DeepSeek。"""
    block = companion_block(api_cfg)
    return bool(block.get("enabled")) and block.get("fallback_on_rate_limit", True)


def is_rate_limit_body(body: str) -> bool:
    raw = body or ""
    lower = raw.lower()
    if any(x in lower for x in ("rate limit", "too many requests", "429")):
        return True
    if any(x in raw for x in ("1305", "1302", "访问量过大", "速率限制", "频率")):
        return True
    return False


def primary_api_cfg(api_cfg: dict[str, Any], *, reason: str = "fallback_rate_limit") -> dict[str, Any]:
    """主 api（DeepSeek）配置，用于 companion 限流回落。"""
    out = {k: v for k, v in api_cfg.items() if not str(k).startswith("_")}
    out["_route"] = reason
    out["_provider_label"] = str(out.get("provider", "deepseek"))
    return out


def can_fallback_from_cfg(cfg: dict[str, Any], api_root: dict[str, Any]) -> bool:
    route = str(cfg.get("_route") or "")
    if route in ("fallback_rate_limit", "persona_hook_primary", "primary", "fallback_no_zhipu_key"):
        return False
    return is_zhipu_cfg(cfg) and companion_fallback_enabled(api_root) and bool(deepseek_api_key())

