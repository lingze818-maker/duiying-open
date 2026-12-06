"""工作区文件读取（须在 index_roots 内）。"""

from __future__ import annotations

from pathlib import Path

import yaml

from tools.index_roots import files_index_roots, resolve_indexed_path, skill_index_roots
from tools.retrieval.files_fts import files_index_enabled

ROOT = Path(__file__).resolve().parent.parent


def _files_cfg() -> dict:
    for name in ("config.yaml", "config.example.yaml"):
        path = ROOT / name
        if path.is_file():
            cfg = yaml.safe_load(path.read_text(encoding="utf-8")) or {}
            return cfg.get("files", {}) or {}
    return {}


def list_files_index() -> str:
    lines = ["# 已索引根目录", ""]
    lines.append("## Skill 通道（search_memory / read_memory）")
    for root in skill_index_roots():
        lines.append(f"- `{root['label']}` → {root['path']}")
    lines.append("")
    if files_index_enabled():
        lines.append("## 工作区文件（search_files / read_file）")
        exts = _files_cfg().get("extensions") or "md,txt,yaml,json,py,..."
        lines.append(f"扩展名：{exts}")
        for root in files_index_roots():
            lines.append(f"- `{root['label']}` → {root['path']}")
    else:
        lines.append("## 工作区文件索引：未启用")
    lines.append("")
    lines.append("读取格式：`label:相对路径`，例如 `notes:weekly.md`")
    return "\n".join(lines)


def read_indexed_file(
    path: str,
    *,
    offset: int = 0,
    max_chars: int | None = None,
) -> tuple[str, bool]:
    ref = path.strip()
    if not ref:
        return "错误：缺少 path。", False
    cfg_max = int(_files_cfg().get("read_max_chars", 10000))
    limit = max_chars if max_chars is not None else cfg_max
    resolved = resolve_indexed_path(ref)
    if not resolved:
        return (
            f"错误：找不到或未授权读取 `{ref}`。"
            "须为已索引根下的文件，格式 `label:相对路径`。",
            False,
        )
    try:
        text = resolved.read_text(encoding="utf-8", errors="replace")
    except OSError as exc:
        return f"错误：读取失败 {exc}", False
    total = len(text)
    if offset < 0:
        offset = 0
    if offset >= total:
        return f"已读完 `{ref}`（共 {total} 字）。", False
    chunk = text[offset : offset + limit]
    more = offset + len(chunk) < total
    header = f"# {ref}\n\n（{offset}–{offset + len(chunk)} / {total} 字）\n\n"
    body = chunk
    if more:
        body += f"\n\n…（还有 {total - offset - len(chunk)} 字，read_file offset={offset + len(chunk)} 续读）"
    return header + body, True
