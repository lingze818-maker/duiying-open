"""逐字 log 源路径与文件白名单（与 Skill 层严格分离）。"""

from __future__ import annotations

import re
from fnmatch import fnmatch
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parent.parent

_DAILY_SUMMARY = re.compile(r"^\d{4}-\d{2}-\d{2}\.md$", re.I)
def _chars(*codes: int) -> str:
    return "".join(chr(c) for c in codes)

_SKIP_PARTS = frozenset({"relay", "_reference", _chars(0x70, 0x65, 0x6E, 0x6F, 0x6D, 0x62, 0x72, 0x65), "skills"})
_SKILL_NAMES = frozenset(
    {
        _chars(0x53, 0x4F, 0x55, 0x4C) + ".md",
        _chars(0x49, 0x44, 0x45, 0x4E, 0x54, 0x49, 0x54, 0x59) + ".md",
        _chars(0x52, 0x49, 0x54, 0x55, 0x41, 0x4C, 0x53) + ".md",
        _chars(0x4D, 0x45, 0x4D, 0x4F, 0x52, 0x59) + ".md",
        _chars(0x4D, 0x45, 0x4D, 0x4F, 0x52, 0x59) + "-detail.md",
    }
)


def _load_verbatim_cfg() -> dict:
    cfg_path = ROOT / "config.yaml"
    if not cfg_path.is_file():
        return {}
    cfg = yaml.safe_load(cfg_path.read_text(encoding="utf-8")) or {}
    return cfg.get("verbatim", {}) or {}


def verbatim_enabled() -> bool:
    return bool(_load_verbatim_cfg().get("enabled", False))


_VALID_MODES = {"append", "readonly"}


def verbatim_sources() -> list[dict]:
    cfg = _load_verbatim_cfg()
    raw = cfg.get("sources") or []
    out: list[dict] = []
    for item in raw:
        if not isinstance(item, dict):
            continue
        path = Path(str(item.get("path", "")).replace("\\", "/"))
        if not path.is_absolute():
            path = ROOT / path
        if not path.is_dir():
            continue
        globs = item.get("index_globs") or ["*.md"]
        mode = str(item.get("mode", "") or "").lower()
        if mode not in _VALID_MODES:
            # pr-agent 审查意见：静默回退 readonly 会让日摘要误杀以同样方式复发且无任何提示
            print(
                f"[verbatim_sources] 警告：源 {path} 的 mode 缺失或非法（{item.get('mode')!r}），"
                "按 readonly 处理——若该源是 append 逐字日志，请修正 config verbatim.sources.mode",
                flush=True,
            )
            mode = "readonly"
        out.append(
            {
                "path": path,
                "mode": mode,
                "globs": list(globs),
            }
        )
    return out


def _glob_match(rel_posix: str, patterns: list[str]) -> bool:
    name = Path(rel_posix).name
    for pat in patterns:
        if fnmatch(rel_posix, pat) or fnmatch(name, pat):
            return True
        if "**" in pat:
            suffix = pat.split("**", 1)[-1].lstrip("/")
            if suffix and fnmatch(name, suffix):
                return True
    return False


def should_index_file(path: Path, source_root: Path, globs: list[str], source_mode: str = "readonly") -> bool:
    if path.suffix.lower() != ".md":
        return False
    try:
        rel = path.relative_to(source_root)
    except ValueError:
        return False
    if any(part in _SKIP_PARTS for part in rel.parts):
        return False
    name = path.name
    if name in _SKILL_NAMES:
        return False
    # append 源（对影自写逐字日志）恰为纯日期命名，不能当日摘要滤掉——
    # 此前该正则把 data/logs 全部逐字文件误杀，search_log 长期空转（2026-09-16 破案）
    if _DAILY_SUMMARY.match(name) and source_mode != "append":
        return False
    rel_posix = rel.as_posix()
    if not _glob_match(rel_posix, globs):
        return False
    return True


def iter_verbatim_files() -> list[tuple[Path, str, Path]]:
    """返回 (文件路径, 来源标签, 源根目录)。"""
    files: list[tuple[Path, str, Path]] = []
    seen: set[Path] = set()
    for src in verbatim_sources():
        root: Path = src["path"]
        globs: list[str] = src["globs"]
        if root.is_relative_to(ROOT):
            label = str(root.relative_to(ROOT)).replace("\\", "/")
        else:
            label = root.name
        for path in sorted(root.rglob("*.md")):
            if not should_index_file(path, root, globs, src.get("mode", "readonly")):
                continue
            resolved = path.resolve()
            if resolved in seen:
                continue
            seen.add(resolved)
            files.append((path, label, root))
    return files
