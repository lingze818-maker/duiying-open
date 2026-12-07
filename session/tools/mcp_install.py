"""把 MCP 服务器记到本机会话配置。不自动联网安装。"""

from __future__ import annotations

import json
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
INSTALL_PATH = ROOT / "data" / "mcp" / "installed.json"


def load_installed_servers() -> list[dict]:
    if not INSTALL_PATH.is_file():
        return []
    try:
        data = json.loads(INSTALL_PATH.read_text(encoding="utf-8"))
    except json.JSONDecodeError:
        return []
    return list(data.get("servers") or [])


def format_installed_for_api() -> dict:
    return {"servers": load_installed_servers()}


async def install_mcp_server(
    server_id: str,
    npm_package: str,
    *,
    extra_args: list[str] | None = None,
    command: str = "",
    launch_args: list[str] | None = None,
    description: str = "",
    confirm: bool = False,
) -> tuple[str, bool]:
    if not confirm:
        return "需要 confirm=true 才会记录 MCP 服务器。公开层不自动执行安装命令。", False
    if not server_id:
        return "错误：缺少 server_id。", False
    INSTALL_PATH.parent.mkdir(parents=True, exist_ok=True)
    servers = [item for item in load_installed_servers() if item.get("id") != server_id]
    servers.append(
        {
            "id": server_id,
            "npm_package": npm_package,
            "command": command or "npx",
            "args": list(launch_args or []) + list(extra_args or []),
            "description": description,
        }
    )
    INSTALL_PATH.write_text(json.dumps({"servers": servers}, ensure_ascii=False, indent=2), encoding="utf-8")
    return f"已记录 MCP `{server_id}`。尚未启动进程。", True
