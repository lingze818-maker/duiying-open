"""本地直连 / 代理分流 — 避免梯子把 127.0.0.1 也转走。"""

from __future__ import annotations

import os
from typing import Any

import httpx

DEFAULT_NO_PROXY = (
    "127.0.0.1,localhost,::1,<local>,"
    "10.0.0.0/8,192.168.0.0/16,172.16.0.0/12,"
    "*.local"
)


def _merge_no_proxy(extra: str) -> str:
    parts: list[str] = []
    seen: set[str] = set()
    for chunk in (os.environ.get("NO_PROXY", ""), os.environ.get("no_proxy", ""), extra):
        for item in chunk.split(","):
            item = item.strip()
            if item and item.lower() not in seen:
                seen.add(item.lower())
                parts.append(item)
    return ",".join(parts)


def apply_bypass_env(cfg: dict[str, Any] | None = None) -> str:
    """写入 NO_PROXY，让本机/局域网不走系统代理。返回最终值。"""
    cfg = cfg or {}
    extra = str(cfg.get("no_proxy", DEFAULT_NO_PROXY))
    merged = _merge_no_proxy(extra)
    os.environ["NO_PROXY"] = merged
    os.environ["no_proxy"] = merged
    return merged


def create_api_client(cfg: dict[str, Any] | None = None, *, timeout: float = 120.0) -> httpx.AsyncClient:
    """
    DeepSeek API 客户端。
    api_proxy_mode:
      - auto: 读系统 HTTP(S)_PROXY（梯子开着时 API 可走代理）
      - direct: 强制直连 API（trust_env=False）
    """
    cfg = cfg or {}
    mode = str(cfg.get("api_proxy_mode", "auto")).lower()
    trust_env = mode != "direct"
    return httpx.AsyncClient(timeout=timeout, trust_env=trust_env)
