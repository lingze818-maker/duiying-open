"""多模型提供者抽象（DeepSeek / OpenAI 兼容 / Ollama 预留）。"""

from __future__ import annotations

from abc import ABC, abstractmethod
from typing import Any

import httpx

from api.retry import retry_async
from tools.net_env import create_api_client


class BaseProvider(ABC):
    name: str = "base"

    def __init__(self, cfg: dict[str, Any], *, api_key: str = "") -> None:
        self.cfg = cfg
        self.api_key = api_key
        self.base_url = str(cfg.get("base_url", "")).rstrip("/")
        self.model = str(cfg.get("model", ""))
        self.max_retries = int(cfg.get("max_retries", 3))
        self.retry_delays = list(cfg.get("retry_delays", [1, 2, 4]))
        self.network_cfg = cfg.get("_network", {}) or {}

    def _headers(self) -> dict[str, str]:
        h = {"Content-Type": "application/json"}
        if self.api_key:
            h["Authorization"] = f"Bearer {self.api_key}"
        return h

    def chat_payload(
        self,
        messages: list[dict[str, Any]],
        *,
        stream: bool,
        tools: list[dict[str, Any]] | None = None,
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "model": self.model,
            "messages": messages,
            "stream": stream,
        }
        if self.cfg.get("temperature") is not None:
            payload["temperature"] = float(self.cfg["temperature"])
        if tools:
            payload["tools"] = tools
        return payload

    @abstractmethod
    async def complete(
        self,
        messages: list[dict[str, Any]],
        *,
        tools: list[dict[str, Any]] | None = None,
    ) -> dict[str, Any]:
        ...

    async def _post_json(self, path: str, payload: dict[str, Any]) -> dict[str, Any]:
        url = f"{self.base_url}{path}"

        async def _call() -> dict[str, Any]:
            async with create_api_client(self.network_cfg, timeout=120.0) as client:
                resp = await client.post(url, headers=self._headers(), json=payload)
                if resp.status_code >= 400:
                    raise httpx.HTTPStatusError(
                        resp.text,
                        request=resp.request,
                        response=resp,
                    )
                return resp.json()

        return await retry_async(
            _call,
            max_retries=self.max_retries,
            delays=self.retry_delays,
        )


class DeepSeekProvider(BaseProvider):
    name = "deepseek"

    async def complete(
        self,
        messages: list[dict[str, Any]],
        *,
        tools: list[dict[str, Any]] | None = None,
    ) -> dict[str, Any]:
        return await self._post_json(
            "/chat/completions",
            self.chat_payload(messages, stream=False, tools=tools),
        )


class OpenAICompatibleProvider(BaseProvider):
    name = "openai_compatible"

    async def complete(
        self,
        messages: list[dict[str, Any]],
        *,
        tools: list[dict[str, Any]] | None = None,
    ) -> dict[str, Any]:
        return await self._post_json(
            "/chat/completions",
            self.chat_payload(messages, stream=False, tools=tools),
        )


class OllamaProvider(BaseProvider):
    name = "ollama"

    async def complete(
        self,
        messages: list[dict[str, Any]],
        *,
        tools: list[dict[str, Any]] | None = None,
    ) -> dict[str, Any]:
        payload = {
            "model": self.model,
            "messages": messages,
            "stream": False,
        }
        return await self._post_json("/api/chat", payload)


def get_provider(
    config: dict[str, Any],
    *,
    api_key: str = "",
) -> BaseProvider:
    api_cfg = dict(config.get("api", {}) or {})
    api_cfg["_network"] = config.get("network", {}) or {}
    provider_name = str(api_cfg.get("provider", "deepseek")).lower()

    local = config.get("local_models", {}) or {}
    ollama_cfg = local.get("ollama", {}) or {}
    if provider_name == "ollama" or (
        provider_name == "auto" and ollama_cfg.get("enabled")
    ):
        ollama = dict(ollama_cfg)
        ollama.setdefault("base_url", "http://localhost:11434")
        ollama.setdefault("model", "llama3")
        ollama["_network"] = api_cfg["_network"]
        return OllamaProvider(ollama, api_key=api_key)

    if provider_name in ("openai", "openai_compatible"):
        return OpenAICompatibleProvider(api_cfg, api_key=api_key)

    return DeepSeekProvider(api_cfg, api_key=api_key)
