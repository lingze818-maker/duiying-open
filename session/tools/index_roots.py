"""可索引根目录（config → memory.index_roots / files.index_roots）。"""

from __future__ import annotations

import re
from fnmatch import fnmatch
from pathlib import Path
from typing import Any

import yaml

ROOT = Path(__file__).resolve().parent.parent

_DAILY_LOG = re.compile(r"^\d{4}-\d{2}-\d{2}-log\.md$", re.I)
_ARCHIVE = re.compile(r".*-存档\.md$", re.I)
_VERBATIM_NAME = re.compile(r"(原文|逐字|-log\.md$|-存档\.md$)", re.I)
_SKIP_DIRS = frozenset(
    {
        ".git",
        ".venv",
        "node_modules",
        "__pycache__",
        ".cursor",
        "relay",
        "extracted_logs",
    }
)
_DEFAULT_SKILL_EXCLUDES = [
    "*-log.md",
    "*-存档.md",
    "extracted_logs/**",
    "_reference/**",
    "relay/**",
]


def _load_cfg() -> dict[str, Any]:
    path = ROOT / "config.yaml"
    if not path.is_file():
        return {}
    return yaml.safe_load(path.read_text(encoding="utf-8")) or {}


def _resolve_path(raw: str) -> Path:
    p = Path(str(raw).replace("\\", "/"))
    return p if p.is_absolute() else ROOT / p


def _root_entries(key: str) -> list[dict[str, Any]]:
    block = (_load_cfg().get(key, {}) or {}) if key != "memory" else (_load_cfg().get("memory", {}) or {})
    if key == "memory":
        roots = block.get("index_roots") or []
    else:
        roots = (_load_cfg().get("files", {}) or {}).get("index_roots") or []
    out: list[dict[str, Any]] = []
    for item in roots:
        if not isinstance(item, dict):
            continue
        path = _resolve_path(str(item.get("path", "")))
        if not path.is_dir():
            continue
        globs = list(item.get("globs") or ["**/*.md"])
        excludes = list(item.get("exclude_globs") or [])
        if key == "memory" and not excludes:
            excludes = list(_DEFAULT_SKILL_EXCLUDES)
        out.append(
            {
                "path": path,
                "label": str(item.get("label") or path.name),
                "globs": globs,
                "exclude_globs": excludes,
                "max_file_kb": int(item.get("max_file_kb", 1024)),
                "extensions": {str(x).lower().lstrip(".") for x in (item.get("extensions") or [])},
            }
        )
    return out


def skill_index_roots() -> list[dict[str, Any]]:
    entries = _root_entries("memory")
    if entries:
        return entries
    memory_dir = ROOT / "data" / "memory"
    if not memory_dir.is_dir():
        return []
    return [
        {
            "path": memory_dir,
            "label": "memory",
            "globs": ["**/*.md"],
            "exclude_globs": list(_DEFAULT_SKILL_EXCLUDES),
            "max_file_kb": 2048,
            "extensions": set(),
        }
    ]


def files_index_roots() -> list[dict[str, Any]]:
    entries = _root_entries("files")
    if entries:
        return entries
    cfg = _load_cfg().get("files", {}) or {}
    if not cfg.get("enabled", False):
        return []
    return []


def _glob_match(rel_posix: str, patterns: list[str]) -> bool:
    name = Path(rel_posix).name
    for pat in patterns:
        if fnmatch(rel_posix, pat) or fnmatch(name, pat):
            return True
        if "**" in pat:
            suffix = pat.split("**", 1)[-1].lstrip("/")
            if suffix and (fnmatch(rel_posix, suffix) or fnmatch(name, suffix)):
                return True
    return False


def _excluded(rel_posix: str, excludes: list[str]) -> bool:
    return bool(excludes) and _glob_match(rel_posix, excludes)


def _allowed_ext(path: Path, extensions: set[str]) -> bool:
    if not extensions:
        return path.suffix.lower() in {".md"}
    return path.suffix.lower().lstrip(".") in extensions or not path.suffix


def iter_skill_files() -> list[tuple[Path, str, Path]]:
    """Skill 通道索引源：(文件, label, root)。"""
    seen: set[Path] = set()
    out: list[tuple[Path, str, Path]] = []
    for root in skill_index_roots():
        base: Path = root["path"]
        globs: list[str] = root["globs"]
        excludes: list[str] = root["exclude_globs"]
        label: str = root["label"]
        max_bytes = int(root["max_file_kb"]) * 1024
        for path in sorted(base.rglob("*")):
            if not path.is_file():
                continue
            if path.suffix.lower() != ".md":
                continue
            try:
                rel = path.relative_to(base)
            except ValueError:
                continue
            if any(part in _SKIP_DIRS for part in rel.parts):
                continue
            rel_posix = rel.as_posix()
            if _excluded(rel_posix, excludes):
                continue
            if _DAILY_LOG.match(path.name) or _ARCHIVE.match(path.name):
                continue
            if _VERBATIM_NAME.search(path.name) and "-log" in path.name.lower():
                continue
            if not _glob_match(rel_posix, globs):
                continue
            if path.stat().st_size > max_bytes:
                continue
            resolved = path.resolve()
            if resolved in seen:
                continue
            seen.add(resolved)
            out.append((path, label, base))
    return out


def iter_workspace_files() -> list[tuple[Path, str, Path]]:
    """工作区文件索引源。"""
    seen: set[Path] = set()
    out: list[tuple[Path, str, Path]] = []
    for root in files_index_roots():
        base: Path = root["path"]
        if not base.is_dir():
            continue
        globs: list[str] = root["globs"]
        excludes: list[str] = root["exclude_globs"]
        label: str = root["label"]
        extensions: set[str] = root["extensions"]
        max_bytes = int(root["max_file_kb"]) * 1024
        for path in sorted(base.rglob("*")):
            if not path.is_file():
                continue
            try:
                rel = path.relative_to(base)
            except ValueError:
                continue
            if any(part in _SKIP_DIRS for part in rel.parts):
                continue
            rel_posix = rel.as_posix()
            if _excluded(rel_posix, excludes):
                continue
            if not _allowed_ext(path, extensions):
                continue
            if not _glob_match(rel_posix, globs):
                continue
            try:
                if path.stat().st_size > max_bytes:
                    continue
            except OSError:
                continue
            resolved = path.resolve()
            if resolved in seen:
                continue
            seen.add(resolved)
            out.append((path, label, base))
    return out


def resolve_indexed_path(ref: str) -> Path | None:
    """`label:相对路径` 或项目内相对路径 → 绝对路径（须在索引根内）。"""
    ref = ref.strip().replace("\\", "/")
    if not ref:
        return None
    if ref.startswith("memory/"):
        ref = ref[len("memory/") :]
    is_win_drive = len(ref) > 1 and ref[1] == ":"
    if ":" in ref and not is_win_drive:
        label, rel = ref.split(":", 1)
        rel = rel.lstrip("/")
        for root in skill_index_roots() + files_index_roots():
            if root["label"] == label:
                candidate = (root["path"] / rel).resolve()
                try:
                    candidate.relative_to(root["path"].resolve())
                except ValueError:
                    return None
                if candidate.is_file():
                    return candidate
        return None
    candidate = (ROOT / ref).resolve()
    if candidate.is_file():
        for root in skill_index_roots() + files_index_roots():
            try:
                candidate.relative_to(root["path"].resolve())
                return candidate
            except ValueError:
                continue
    return None
