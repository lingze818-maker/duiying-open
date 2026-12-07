"""记忆读取。只允许配置过的索引根，不内置人格目录。"""

from __future__ import annotations

from pathlib import Path

from tools.index_roots import resolve_indexed_path, skill_index_roots

ROOT = Path(__file__).resolve().parent.parent
MEMORY_DIR = ROOT / "data" / "memory"
LAYER_PATHS: dict[str, Path] = {}


def resolve_memory_target(target: str) -> Path | None:
    target = target.strip().replace("\\", "/")
    if not target or ".." in target.split("/"):
        return None
    if target in LAYER_PATHS:
        return LAYER_PATHS[target]
    indexed = resolve_indexed_path(target)
    if indexed:
        return indexed
    candidate = (MEMORY_DIR / target.removeprefix("memory/")).resolve()
    try:
        candidate.relative_to(MEMORY_DIR.resolve())
    except ValueError:
        return None
    return candidate if candidate.is_file() else None


def list_memory_index() -> str:
    lines = ["# 记忆索引", ""]
    roots = skill_index_roots()
    if not roots:
        lines.append("未配置 memory.index_roots，也没有 data/memory。")
        return "\n".join(lines)
    for root in roots:
        lines.append(f"- `{root['label']}` → {root['path'].name}")
    return "\n".join(lines)


def read_memory_file(target: str) -> str:
    path = resolve_memory_target(target)
    if path is None or not path.is_file():
        return f"错误：找不到 `{target}`。"
    return path.read_text(encoding="utf-8", errors="replace")[:12000]


def search_memory_files(query: str) -> str:
    from tools.retrieval.local_fts import search_local

    text, _ok = search_local(query)
    return text
