"""公开会话目录的脱敏扫描。模式由码点拼出，源码里不写那些名字。"""

from __future__ import annotations

import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def _s(*codes: int) -> str:
    return "".join(chr(code) for code in codes)


def _patterns() -> list[tuple[re.Pattern[str], str]]:
    names = [
        _s(0x7075, 0x6CFD),
        _s(0x6234, 0x601D, 0x9E92),
        _s(0x90A3, 0x523B, 0x590F),
        _s(0x938F, 0x8679),
        _s(0x938F, 0x749F),
        _s(0x9364, 0x8679),
        _s(0x9364, 0x749F),
        _s(0x946B, 0x8679),
        _s(0x946B, 0x749F),
        _s(0x9F99, 0x5DE2),
        _s(0x543E, 0x5E08),
        _s(0x5929, 0x9752),
        _s(0x8C46, 0x5305),
    ]
    latin = [
        _s(0x61, 0x6E, 0x61, 0x78, 0x61),
        _s(0x6C, 0x6F, 0x6E, 0x67, 0x63, 0x68, 0x61, 0x6F),
        _s(0x31, 0x35, 0x36, 0x35, 0x37),
    ]
    persona = [
        _s(0x53, 0x4F, 0x55, 0x4C) + ".md",
        _s(0x49, 0x44, 0x45, 0x4E, 0x54, 0x49, 0x54, 0x59) + ".md",
        _s(0x70, 0x65, 0x6E, 0x6F, 0x6D, 0x62, 0x72, 0x65),
        _s(0x48, 0x41, 0x4E, 0x44, 0x4F, 0x46, 0x46),
    ]
    drive_c = _s(0x43, 0x3A, 0x5C)
    drive_d = _s(0x44, 0x3A, 0x5C)
    home = _s(0x2F, 0x55, 0x73, 0x65, 0x72, 0x73, 0x2F)
    mail = _s(0x40, 0x67, 0x6D, 0x61, 0x69, 0x6C)
    qq = _s(0x40) + "qq" + _s(0x2E) + "com"
    secret = _s(0x73, 0x6B, 0x2D)
    akia = _s(0x41, 0x4B, 0x49, 0x41)
    customer = _s(0x49, 0x51, 0x53)
    return [
        (re.compile("|".join(re.escape(name) for name in names)), "name"),
        (re.compile("|".join(latin), re.I), "id"),
        (re.compile("|".join(re.escape(name) for name in persona)), "file"),
        (re.compile(re.escape(drive_c)), "drive"),
        (re.compile(re.escape(drive_d)), "drive"),
        (re.compile(re.escape(home)), "home"),
        (re.compile(re.escape(mail), re.I), "mail"),
        (re.compile(re.escape(qq), re.I), "mail"),
        (re.compile(r"\b" + re.escape(secret) + r"[A-Za-z0-9]"), "secret"),
        (re.compile(r"\b" + re.escape(akia)), "secret"),
        (re.compile(re.escape(customer)), "customer"),
    ]


def _fictional_path_fixture(rel: str, line: str) -> bool:
    if rel != "tests/test_state_aware_compaction.py":
        return False
    secret = _s(0x43, 0x3A, 0x5C, 0x5C) + "secret"
    atlas = _s(0x44, 0x3A, 0x5C) + "atlas"
    return secret in line or atlas in line or ("atlas" in line and "trip.md" in line)


def test_名字模式盖住正确写法和已收录的错写():
    name_re = next(pattern for pattern, label in _patterns() if label == "name")
    required = (
        (0x938F, 0x8679),
        (0x938F, 0x749F),
        (0x9364, 0x8679),
        (0x9364, 0x749F),
        (0x946B, 0x8679),
        (0x946B, 0x749F),
    )
    missed = [
        "+".join(f"U+{code:04X}" for code in pair)
        for pair in required
        if not name_re.search(_s(*pair))
    ]
    assert missed == []


def test_session树没有私人称谓密钥和本机路径():
    hits: list[str] = []
    patterns = _patterns()
    for path in ROOT.rglob("*"):
        if not path.is_file():
            continue
        if any(part in {".venv", "__pycache__", ".pytest_cache", "data"} for part in path.parts):
            continue
        if path.suffix.lower() in {".png", ".ico", ".icns"}:
            continue
        rel = path.relative_to(ROOT).as_posix()
        text = path.read_text(encoding="utf-8", errors="replace")
        for lineno, line in enumerate(text.splitlines(), 1):
            if _fictional_path_fixture(rel, line):
                continue
            for pattern, label in patterns:
                if pattern.search(line):
                    hits.append(f"{rel}:{lineno} {label}")
    assert hits == [], "\n".join(hits)
