"""公开会话目录的脱敏扫描。虚构的路径切分样例单独允许。"""

from __future__ import annotations

import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]

PATTERNS = [
    (re.compile(r"灵泽|戴思麒|那刻夏|鑫虹|鑫璟|龙巢|吾师"), "个人称谓"),
    (re.compile(r"anaxa", re.I), "个人称谓"),
    (re.compile(r"C:\\"), "Windows 盘符"),
    (re.compile(r"D:\\"), "Windows 盘符"),
    (re.compile(r"/Users/"), "本机用户目录"),
    (re.compile(r"@gmail", re.I), "邮箱"),
    (re.compile(r"@qq\.com", re.I), "邮箱"),
    (re.compile(r"\bsk-[A-Za-z0-9]"), "密钥样式"),
    (re.compile(r"\bAKIA"), "密钥样式"),
    (re.compile(r"豆包"), "附件来源"),
    (re.compile(r"15657"), "本机用户"),
    (re.compile(r"longchao", re.I), "私有项目"),
    (re.compile(r"IQS"), "客户材料"),
    (re.compile(r"SOUL\.md|IDENTITY\.md|MEMORY\.md|penombre|HANDOFF"), "私人档案"),
]

def _fictional_path_fixture(rel: str, line: str) -> bool:
    """量尺和路径穿越用例里的虚构盘符，不是本机路径。"""
    if rel != "tests/test_state_aware_compaction.py":
        return False
    two = "\\" + "\\"
    return ("C:" + two + "secret") in line or ("atlas" in line and "trip.md" in line)


def test_session树没有私人称谓密钥和本机路径():
    hits: list[str] = []
    for path in ROOT.rglob("*"):
        if not path.is_file():
            continue
        if any(part in {".venv", "__pycache__", ".pytest_cache", "data"} for part in path.parts):
            continue
        rel = path.relative_to(ROOT).as_posix()
        if rel == "tests/test_denylist.py":
            continue
        text = path.read_text(encoding="utf-8", errors="replace")
        for lineno, line in enumerate(text.splitlines(), 1):
            if _fictional_path_fixture(rel, line):
                continue
            scrubbed = line
            for pattern, label in PATTERNS:
                if pattern.search(scrubbed):
                    hits.append(f"{rel}:{lineno} {label} {line.strip()[:80]}")
    assert hits == [], "\n".join(hits)
