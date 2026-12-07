"""从 config.yaml 读取 MCP Server 列表。"""

from __future__ import annotations

import sys
from pathlib import Path
from typing import Any

import yaml

ROOT = Path(__file__).resolve().parent.parent.parent


def load_mcp_cfg() -> dict[str, Any]:
    path = ROOT / "config.yaml"
    if not path.is_file():
        return {}
    cfg = yaml.safe_load(path.read_text(encoding="utf-8")) or {}
    return cfg.get("mcp", {}) or {}


def mcp_enabled() -> bool:
    return bool(load_mcp_cfg().get("enabled", False))


def list_server_configs() -> list[dict[str, Any]]:
    cfg = load_mcp_cfg()
    if not cfg.get("enabled", False):
        return []
    servers = list(cfg.get("servers") or [])
    # 聊天 install_capability 写入的 MCP
    try:
        from tools.mcp_install import load_installed_servers

        for s in load_installed_servers():
            if isinstance(s, dict) and s.get("id"):
                servers.append(s)
    except Exception:
        pass
    if servers:
        out = [s for s in servers if isinstance(s, dict) and s.get("enabled", True)]
    else:
        out = []

    # 内置 MCP 与已安装并存
    if cfg.get("auto_builtin", True):
        script = ROOT / "scripts" / "mcp_duiying_builtin.py"
        if script.is_file():
            bid = "duiying"
            if not any(str(s.get("id")) == bid for s in out):
                out.append(
                    {
                        "id": bid,
                        "enabled": True,
                        "transport": "stdio",
                        "command": sys.executable,
                        "args": [str(script)],
                        "danger_level": "safe",
                        "description": "对影内置 MCP（时间等）",
                    }
                )
    if out:
        return out

    return []


def tool_timeout() -> float:
    return float(load_mcp_cfg().get("tool_timeout", 60))


def connect_timeout() -> float:
    return float(load_mcp_cfg().get("connect_timeout", 30))
