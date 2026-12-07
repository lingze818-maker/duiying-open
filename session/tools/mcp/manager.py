"""MCP 连接管理：stdio 子进程 + 工具列表缓存。"""

from __future__ import annotations

import asyncio
import json
import logging
from contextlib import AsyncExitStack
from dataclasses import dataclass, field
from typing import Any

from tools.mcp.config import (
    connect_timeout,
    list_server_configs,
    mcp_enabled,
    tool_timeout,
)
from tools.mcp.schema import mcp_tool_to_openai, parse_qualified_name, qualify_tool_name

log = logging.getLogger("duiying.mcp")

try:
    from mcp import ClientSession, StdioServerParameters
    from mcp.client.stdio import stdio_client

    _MCP_AVAILABLE = True
except ImportError:
    ClientSession = None  # type: ignore[misc, assignment]
    StdioServerParameters = None  # type: ignore[misc, assignment]
    stdio_client = None  # type: ignore[misc, assignment]
    _MCP_AVAILABLE = False


@dataclass
class _ServerConn:
    server_id: str
    cfg: dict[str, Any]
    stack: AsyncExitStack = field(default_factory=AsyncExitStack)
    session: Any = None
    tools: list[dict[str, Any]] = field(default_factory=list)
    error: str = ""


def _tool_result_text(result: Any) -> str:
    parts: list[str] = []
    for block in getattr(result, "content", None) or []:
        text = getattr(block, "text", None)
        if text:
            parts.append(text)
        elif isinstance(block, dict) and block.get("text"):
            parts.append(str(block["text"]))
    if parts:
        return "\n".join(parts)
    return json.dumps({"content": str(result)}, ensure_ascii=False)[:8000]


class MCPManager:
    def __init__(self) -> None:
        self._lock = asyncio.Lock()
        self._servers: dict[str, _ServerConn] = {}
        self._openai_tools: list[dict[str, Any]] = []
        self._started = False

    async def startup(self) -> dict[str, Any]:
        async with self._lock:
            if not mcp_enabled():
                return {"enabled": False, "reason": "mcp.enabled=false"}
            if not _MCP_AVAILABLE:
                return {"enabled": False, "reason": "未安装 mcp 包，请 pip install 'mcp>=1.27,<2'"}
            await self._shutdown_unlocked()
            stats: dict[str, Any] = {"enabled": True, "servers": {}, "tools": 0}
            for cfg in list_server_configs():
                sid = str(cfg.get("id", "")).strip()
                if not sid:
                    continue
                conn = await self._connect_server(sid, cfg)
                self._servers[sid] = conn
                stats["servers"][sid] = {
                    "ok": not conn.error,
                    "tools": len(conn.tools),
                    "error": conn.error or None,
                }
                stats["tools"] += len(conn.tools)
            self._openai_tools = []
            for conn in self._servers.values():
                self._openai_tools.extend(conn.tools)
            self._started = True
            log.info("[MCP] 启动完成 · %d 个工具 · servers=%s", len(self._openai_tools), list(self._servers))
            return stats

    async def shutdown(self) -> None:
        async with self._lock:
            await self._shutdown_unlocked()

    async def _shutdown_unlocked(self) -> None:
        for conn in self._servers.values():
            try:
                await conn.stack.aclose()
            except Exception as exc:  # noqa: BLE001
                log.warning("[MCP] 关闭 %s 失败: %s", conn.server_id, exc)
        self._servers.clear()
        self._openai_tools = []
        self._started = False

    async def _connect_server(self, server_id: str, cfg: dict[str, Any]) -> _ServerConn:
        conn = _ServerConn(server_id=server_id, cfg=cfg)
        command = str(cfg.get("command", "")).strip()
        if not command:
            conn.error = "缺少 command"
            return conn
        args = [str(a) for a in (cfg.get("args") or [])]
        env = cfg.get("env") if isinstance(cfg.get("env"), dict) else None
        try:
            params = StdioServerParameters(command=command, args=args, env=env)
            read, write = await asyncio.wait_for(
                conn.stack.enter_async_context(stdio_client(params)),
                timeout=connect_timeout(),
            )
            session = await conn.stack.enter_async_context(ClientSession(read, write))
            await asyncio.wait_for(session.initialize(), timeout=connect_timeout())
            conn.session = session
            listed = await asyncio.wait_for(session.list_tools(), timeout=connect_timeout())
            for tool in listed.tools:
                conn.tools.append(mcp_tool_to_openai(server_id, tool))
        except Exception as exc:  # noqa: BLE001
            conn.error = str(exc)
            log.warning("[MCP] 连接 %s 失败: %s", server_id, exc)
            try:
                await conn.stack.aclose()
            except Exception:  # noqa: BLE001
                pass
        return conn

    def openai_tools(self) -> list[dict[str, Any]]:
        return list(self._openai_tools)

    def status(self) -> dict[str, Any]:
        if not mcp_enabled():
            return {"enabled": False}
        return {
            "enabled": True,
            "sdk": _MCP_AVAILABLE,
            "started": self._started,
            "tool_count": len(self._openai_tools),
            "servers": {
                sid: {
                    "tools": len(c.tools),
                    "error": c.error or None,
                }
                for sid, c in self._servers.items()
            },
        }

    async def call(self, qualified_name: str, arguments: dict[str, Any]) -> str:
        parsed = parse_qualified_name(qualified_name)
        if not parsed:
            return f"错误：无效的 MCP 工具名 `{qualified_name}`"
        server_id, tool_name = parsed
        async with self._lock:
            conn = self._servers.get(server_id)
            if not conn or not conn.session:
                return f"错误：MCP 服务 `{server_id}` 未连接（{conn.error if conn else '无'}）"
            session = conn.session
        try:
            result = await asyncio.wait_for(
                session.call_tool(tool_name, arguments=arguments),
                timeout=tool_timeout(),
            )
            return _tool_result_text(result)
        except Exception as exc:  # noqa: BLE001
            return f"错误：MCP 调用 {server_id}/{tool_name} 失败：{exc}"


_manager: MCPManager | None = None


def get_mcp_manager() -> MCPManager:
    global _manager
    if _manager is None:
        _manager = MCPManager()
    return _manager
