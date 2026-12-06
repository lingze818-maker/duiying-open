"""公开预设只有本仓库的记忆引擎，默认不安装。"""

from __future__ import annotations

from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
REPO = ROOT.parent

PRESETS = {
    "duiying-memory": {
        "id": "duiying-memory",
        "title": "对影记忆上浮",
        "command": "node",
        "args": [str(REPO / "mcp" / "server.mjs")],
        "description": "调用仓库根目录的 MCP，而不是再拷一份引擎。",
    }
}


def list_mcp_presets_text() -> str:
    lines = ["# MCP 预设", ""]
    for preset in PRESETS.values():
        lines.append(f"- `{preset['id']}` {preset['title']}：{preset['description']}")
    lines.append("")
    lines.append("安装需要 confirm=true，且不会自动启动。")
    return "\n".join(lines)


async def install_mcp_preset(preset_id: str, *, confirm: bool = False) -> tuple[str, bool]:
    preset = PRESETS.get(preset_id)
    if not preset:
        return f"错误：没有预设 `{preset_id}`。", False
    from tools.mcp_install import install_mcp_server

    return await install_mcp_server(
        preset["id"],
        "",
        command=preset["command"],
        launch_args=preset["args"],
        description=preset["description"],
        confirm=confirm,
    )
