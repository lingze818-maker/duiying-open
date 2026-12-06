"""工作区改文件。默认关闭，且必须显式 confirm。"""

from __future__ import annotations

from pathlib import Path

import yaml

from tools.index_roots import resolve_indexed_path

ROOT = Path(__file__).resolve().parent.parent


def _cfg() -> dict:
    for name in ("config.yaml", "config.example.yaml"):
        path = ROOT / name
        if path.is_file():
            data = yaml.safe_load(path.read_text(encoding="utf-8")) or {}
            return (data.get("tools") or {})
    return {}


def dev_tools_enabled() -> bool:
    return bool(_cfg().get("dev_enabled", False))


def read_workspace_file(path: str, *, offset: int = 0) -> tuple[str, bool]:
    if not dev_tools_enabled():
        return "错误：开发工具未启用。", False
    from tools.files_tools import read_indexed_file

    return read_indexed_file(path, offset=offset)


def apply_workspace_patch(path: str, old_text: str, new_text: str, *, confirm: bool) -> tuple[str, bool]:
    if not dev_tools_enabled():
        return "错误：开发工具未启用。", False
    if not confirm:
        return "需要 confirm=true 才会改文件。", False
    target = resolve_indexed_path(path)
    if target is None:
        return f"错误：未授权路径 `{path}`。", False
    text = target.read_text(encoding="utf-8")
    if old_text not in text:
        return "错误：找不到要替换的原文。", False
    target.write_text(text.replace(old_text, new_text, 1), encoding="utf-8")
    return f"已修改 {path}", True


async def run_workspace_command(command: str, *, confirm: bool) -> tuple[str, bool]:
    del command
    if not dev_tools_enabled() or not confirm:
        return "错误：命令执行默认关闭。公开会话层不代跑本机脚本。", False
    return "错误：公开会话层不提供任意命令执行。", False
