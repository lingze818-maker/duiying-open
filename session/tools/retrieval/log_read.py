"""逐字 log 按日期/文件名读取（与 search_log 片段检索互补）。"""

from __future__ import annotations

import re
from pathlib import Path

import yaml

from tools.verbatim_sources import ROOT, iter_verbatim_files, verbatim_enabled

_DATE_ISO = re.compile(r"^(\d{4})[-年./](\d{1,2})[-月./]?(\d{1,2})")
_DUIYING_LOGS = ROOT / "data" / "logs"
_SOURCE_ALIASES = {
    "workbuddy": "workbuddy",
    "wb": "workbuddy",
    "外挂": "workbuddy",
    "duiying": "duiying",
    "对影": "duiying",
    "auto": "auto",
}


def _verbatim_cfg() -> dict:
    cfg_path = ROOT / "config.yaml"
    if not cfg_path.is_file():
        return {}
    cfg = yaml.safe_load(cfg_path.read_text(encoding="utf-8")) or {}
    return cfg.get("verbatim", {}) or {}


def read_max_chars() -> int:
    return int(_verbatim_cfg().get("read_max_chars", 10000))


def normalize_log_date(raw: str) -> str | None:
    """归一化为 YYYY-MM-DD。"""
    t = (raw or "").strip()
    if not t:
        return None
    m = _DATE_ISO.match(t)
    if not m:
        return None
    y, mo, d = int(m.group(1)), int(m.group(2)), int(m.group(3))
    return f"{y:04d}-{mo:02d}-{d:02d}"


def normalize_source(raw: str | None) -> str:
    key = (raw or "auto").strip().lower()
    return _SOURCE_ALIASES.get(key, "auto")


def is_duiying_append_log(path: Path) -> bool:
    try:
        path.resolve().relative_to(_DUIYING_LOGS.resolve())
    except ValueError:
        return False
    return bool(re.match(r"^\d{4}-\d{2}-\d{2}\.md$", path.name, re.I))


def is_workbuddy_log(label: str, path: Path) -> bool:
    if is_duiying_append_log(path):
        return False
    return label != "data/logs"


def _score_date_match(path: Path, label: str, iso_date: str) -> int:
    name = path.name
    rel = path.as_posix().replace("\\", "/")

    if is_duiying_append_log(path) and name.startswith(iso_date):
        return 55

    if name == f"{iso_date}-log.md":
        return 120
    if name.startswith(f"{iso_date}-") and name.endswith(".md") and "-log" in name:
        return 115
    if name.startswith(iso_date) and "-log" in name:
        return 110
    if iso_date in name and "extracted_logs" in rel:
        return 105
    if iso_date in name:
        return 80 if is_workbuddy_log(label, path) else 40
    return 0


def _score_file_match(path: Path, root: Path, query: str) -> int:
    q = query.strip().lower()
    if not q:
        return 0
    rel = path.relative_to(root).as_posix().lower()
    name = path.name.lower()
    if name == q or rel == q:
        return 100
    if name == q + ".md" or rel.endswith("/" + q):
        return 90
    if q in rel or q in name:
        return 50 + min(len(q), 20)
    return 0


def resolve_log_files(
    *,
    date: str | None = None,
    file: str | None = None,
    source: str = "auto",
) -> list[tuple[Path, str]]:
    """返回 [(路径, 来源标签)]，按匹配度排序。默认 WorkBuddy 归档优先于对影聊天 log。"""
    if not date and not file:
        return []

    src = normalize_source(source)
    iso = normalize_log_date(date) if date else None
    scored: list[tuple[int, Path, str]] = []

    if iso:
        append = _DUIYING_LOGS / f"{iso}.md"
        if append.is_file() and src in ("auto", "duiying"):
            scored.append((_score_date_match(append, "data/logs", iso), append, "data/logs"))

    for path, label, root in iter_verbatim_files():
        if src == "duiying" and is_workbuddy_log(label, path):
            continue
        if src == "workbuddy" and is_duiying_append_log(path):
            continue
        score = 0
        if iso:
            score = max(score, _score_date_match(path, label, iso))
        if file:
            score = max(score, _score_file_match(path, root, file))
        if score > 0:
            scored.append((score, path, label))

    if not scored:
        return []

    scored.sort(key=lambda x: (-x[0], -x[1].stat().st_size, x[1].as_posix()))
    seen: set[Path] = set()
    out: list[tuple[Path, str]] = []
    for _s, path, label in scored:
        resolved = path.resolve()
        if resolved in seen:
            continue
        seen.add(resolved)
        out.append((path, label))
    return out


def read_log_file(
    *,
    date: str | None = None,
    file: str | None = None,
    source: str = "auto",
    offset: int = 0,
    max_chars: int | None = None,
) -> tuple[str, bool]:
    if not verbatim_enabled():
        return "错误：逐字检索未启用（config verbatim.enabled）。", False
    if not date and not file:
        return "错误：请提供 date（如 2026-07-06）或 file（文件名/路径片段）。", False

    limit = max_chars if max_chars is not None else read_max_chars()
    limit = max(500, min(limit, 20000))
    offset = max(0, int(offset))

    matches = resolve_log_files(date=date, file=file, source=source)
    if not matches:
        hint = []
        if date:
            hint.append(f"日期 {date}")
        if file:
            hint.append(f"文件 {file}")
        if normalize_source(source) != "auto":
            hint.append(f"来源 {source}")
        return (
            f"未找到匹配的逐字文件（{' · '.join(hint)}）。"
            "WorkBuddy 归档多为 YYYY-MM-DD-log.md；可先用 search_log 搜关键词拿路径。",
            False,
        )

    if len(matches) > 1 and file and not date:
        lines = ["找到多个逐字文件，请指定更精确的 file 或改用 date：", ""]
        for path, label in matches[:8]:
            lines.append(f"- [{label}] {path.name}")
        if len(matches) > 8:
            lines.append(f"- … 另有 {len(matches) - 8} 个")
        return "\n".join(lines), False

    path, label = matches[0]
    try:
        text = path.read_text(encoding="utf-8")
    except OSError as exc:
        return f"错误：无法读取 {path.name}：{exc}", False

    total = len(text)
    if offset >= total:
        return (
            f"文件 [{label}] {path.name} 共 {total} 字，offset={offset} 已超出末尾。",
            False,
        )

    chunk = text[offset : offset + limit]
    truncated = offset + len(chunk) < total
    header = f"# 逐字读取 · [{label}] {path.name}\n\n"
    meta = f"（全文 {total} 字 · 本次 {offset}–{offset + len(chunk)}"
    if truncated:
        meta += f" · 未完，可用 offset={offset + len(chunk)} 续读"
    meta += "）\n\n"

    body = chunk
    if truncated and not body.endswith("\n"):
        body = body.rstrip() + "\n\n…（已达 read_max_chars 上限，调用 read_log 并增大 offset 续读）"

    footer = ""
    if len(matches) > 1 and date and not file:
        alts = [
            f"- [{lab}] {p.name}"
            for p, lab in matches[1:5]
            if p.resolve() != path.resolve()
        ]
        if alts:
            footer = (
                "\n\n---\n同日/同查其它逐字文件（可用 read_log(file=文件名)）：\n"
                + "\n".join(alts)
            )

    return header + meta + body + footer, True
