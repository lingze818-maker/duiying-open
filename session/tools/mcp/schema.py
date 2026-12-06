"""MCP Tool ↔ OpenAI function 格式转换。"""

from __future__ import annotations

from typing import Any

MCP_SEP = "__"


def qualify_tool_name(server_id: str, tool_name: str) -> str:
    return f"mcp{MCP_SEP}{server_id}{MCP_SEP}{tool_name}"


def parse_qualified_name(name: str) -> tuple[str, str] | None:
    if not name.startswith(f"mcp{MCP_SEP}"):
        return None
    parts = name.split(MCP_SEP, 2)
    if len(parts) != 3:
        return None
    return parts[1], parts[2]


def mcp_tool_to_openai(server_id: str, tool: Any) -> dict[str, Any]:
    schema = getattr(tool, "inputSchema", None) or {}
    if not isinstance(schema, dict):
        schema = {}
    params = dict(schema)
    if params.get("type") != "object":
        params = {"type": "object", "properties": params.get("properties", {})}
    if "properties" not in params:
        params["properties"] = {}
    return {
        "type": "function",
        "function": {
            "name": qualify_tool_name(server_id, tool.name),
            "description": f"[MCP·{server_id}] {tool.description or tool.name}",
            "parameters": params,
        },
    }
