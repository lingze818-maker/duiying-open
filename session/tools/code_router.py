"""从句子里抽出可能的文件名，供工作区预取。"""

from __future__ import annotations

import re

_FILE = re.compile(r"[\w./\\-]+\.(?:py|md|json|yaml|yml|js|mjs|ts|html|css)")


def extract_code_queries(text: str) -> list[str]:
    return _FILE.findall(text or "")[:4]


def should_prefetch_files(text: str) -> bool:
    return bool(extract_code_queries(text))
