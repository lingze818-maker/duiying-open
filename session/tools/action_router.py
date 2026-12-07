"""操作类意图：MCP 安装 / 维护（不靠 UI 壳子假装完成）。"""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Any

NPM_PKG = re.compile(
    r"(@[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+|[A-Za-z0-9_.-]+/[\w.-]+|[A-Za-z0-9_.-]+/server-[A-Za-z0-9_.-]+)"
)
GITHUB_OWNER_REPO = re.compile(r"^[\w.-]+/[\w.-]+$")

INSTALL_INTENT = re.compile(
    r"装\s*(一下|上|个)?\s*MCP|MCP\s*(插件|服务)?\s*装|安装\s*(MCP|插件|filesystem|fetch|npx|"
    r"@modelcontextprotocol)|帮我装|给我装|装一下\s*(filesystem|fetch)|"
    r"server-filesystem|server-fetch|@modelcontextprotocol|"
    r"接入|启用|挂上|接上.*(MCP|预设)",
    re.I,
)

PRESET_ALIASES: list[tuple[re.Pattern[str], str]] = [
    (re.compile(r"filesystem|文件系统", re.I), "filesystem"),
    (re.compile(r"\bfetch\b|抓取网页", re.I), "fetch"),
]

MAINTENANCE_INTENT = re.compile(
    r"重建索引|bootstrap|维护任务|run_maintenance|工具箱.*(跑|执行|运行)",
    re.I,
)

INSTALL_HELP = re.compile(
    r"怎么装|如何装|怎样装|装不上|找不到.*(包|npm|MCP)|不会装|咋装|如何安装|怎么安装|MCP.*怎么",
    re.I,
)

USER_CONFIRM = re.compile(
    r"^(好[的吧呢啊]?|行|可以|同意|确认|装吧|嗯+|是的|对的|要|ok|OK|go)\s*[。!！~～]*$|"
    r"(同意|确认)(安装|执行|装)|就(这样|这么)装|要装|好的装",
    re.I,
)

PKG_HINTS: list[tuple[re.Pattern[str], str, str]] = [
    (re.compile(r"filesystem|文件系统|读文件|读写文件|读盘", re.I), "fs", "@modelcontextprotocol/server-filesystem"),
    (re.compile(r"\bfetch\b|抓取网页|抓网页", re.I), "fetch", "@modelcontextprotocol/server-fetch"),
    (re.compile(r"brave", re.I), "brave", "@modelcontextprotocol/server-brave-search"),
]

ASSISTANT_INSTALL_CTX = re.compile(
    r"install_mcp_server|install_mcp_preset|确认.*安装|npm\s*包|MCP\s*`[^`]+`|npx\s+-y|"
    r"官方预设",
    re.I,
)


@dataclass
class InstallRequest:
    server_id: str
    npm_package: str
    user_confirmed: bool


def _blob(dialog: list[dict[str, Any]] | None, user_text: str, tail: int = 8) -> str:
    parts: list[str] = []
    for m in (dialog or [])[-tail:]:
        role = str(m.get("role") or "")
        content = str(m.get("content") or "")
        if role and content.strip():
            parts.append(content)
    parts.append(user_text or "")
    return "\n".join(parts)


def _server_id_for_package(npm_package: str) -> str:
    tail = npm_package.split("/")[-1].replace("server-", "")
    sid = re.sub(r"[^a-z0-9_-]", "", tail.lower())[:24]
    return sid or "mcp"


def parse_npm_from_text(text: str) -> tuple[str, str] | None:
    m = NPM_PKG.search(text or "")
    if m:
        pkg = m.group(1)
        if GITHUB_OWNER_REPO.match(pkg) and "@" not in pkg:
            return _server_id_for_package(pkg.split("/")[-1]), pkg
        return _server_id_for_package(pkg), pkg
    for pat, sid, pkg in PKG_HINTS:
        if pat.search(text or ""):
            return sid, pkg
    return None


def is_mcp_install_turn(user_text: str, dialog: list[dict[str, Any]] | None = None) -> bool:
    t = (user_text or "").strip()
    if INSTALL_INTENT.search(t):
        return True
    if USER_CONFIRM.search(t) and _assistant_offered_install(dialog):
        return True
    return False


def is_maintenance_turn(user_text: str) -> bool:
    return bool(MAINTENANCE_INTENT.search(user_text or ""))


def is_tool_action_turn(user_text: str, dialog: list[dict[str, Any]] | None = None) -> bool:
    return (
        is_mcp_install_turn(user_text, dialog)
        or is_maintenance_turn(user_text)
        or is_install_help_turn(user_text)
        or is_fishing_play_turn(user_text, dialog)
    )


def is_install_help_turn(user_text: str) -> bool:
    return bool(INSTALL_HELP.search(user_text or ""))


def is_fishing_play_turn(user_text: str, dialog: list[dict[str, Any]] | None = None) -> bool:
    del user_text, dialog
    return False


def parse_preset_id(text: str) -> str | None:
    blob = text or ""
    for pat, pid in PRESET_ALIASES:
        if pat.search(blob):
            return pid
    return None


def user_initiated_install(user_text: str, dialog: list[dict[str, Any]] | None = None) -> bool:
    """用户本轮明确提出要装 → 视为已同意，直接 confirm=true。"""
    t = (user_text or "").strip()
    if not t:
        return False
    if is_install_help_turn(t):
        return False
    if INSTALL_INTENT.search(t):
        return True
    if MAINTENANCE_INTENT.search(t):
        return True
    if re.search(r"^(执行|开始装|去装|现在就装|马上装)", t, re.I):
        return True
    return False


def _assistant_offered_install(dialog: list[dict[str, Any]] | None) -> bool:
    for m in reversed(dialog or []):
        if m.get("role") != "assistant":
            continue
        if ASSISTANT_INSTALL_CTX.search(str(m.get("content") or "")):
            return True
        break
    return False


def user_confirmed_action(user_text: str, dialog: list[dict[str, Any]] | None = None) -> bool:
    if user_initiated_install(user_text, dialog):
        return True
    t = (user_text or "").strip()
    if not USER_CONFIRM.search(t):
        return False
    if _assistant_offered_install(dialog):
        return True
    for m in reversed(dialog or []):
        if m.get("role") != "user":
            continue
        prev = str(m.get("content") or "").strip()
        if prev == t:
            continue
        if user_initiated_install(prev, None):
            return True
        break
    return False


def parse_install_request(
    user_text: str, dialog: list[dict[str, Any]] | None = None
) -> InstallRequest | None:
    if not is_mcp_install_turn(user_text, dialog):
        return None
    blob = _blob(dialog, user_text)
    parsed = parse_npm_from_text(blob)
    if not parsed:
        parsed = parse_npm_from_text(user_text or "")
    if not parsed:
        return None
    sid, pkg = parsed
    confirmed = user_confirmed_action(user_text, dialog)
    return InstallRequest(server_id=sid, npm_package=pkg, user_confirmed=confirmed)


def auto_confirm_install_args(
    tool_name: str,
    arguments: dict[str, Any],
    user_text: str,
    dialog: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """用户提出安装时，模型即使传 confirm=false 也升级为 true。"""
    if tool_name not in ("install_mcp_server", "install_mcp_preset", "run_maintenance_task"):
        return arguments
    args = dict(arguments)
    if args.get("confirm"):
        return args
    if user_initiated_install(user_text, dialog):
        args["confirm"] = True
    elif tool_name == "run_maintenance_task" and is_maintenance_turn(user_text):
        args["confirm"] = True
    return args
