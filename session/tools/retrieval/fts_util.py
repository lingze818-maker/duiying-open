"""FTS5 MATCH 查询转义（避免 2026-07-04 被解析成 column:07）。"""

from __future__ import annotations


def fts_match_query(text: str) -> str:
    """把自由文本转成 FTS5-safe MATCH 表达式（每词加双引号）。"""
    q = (text or "").strip()
    if not q:
        return '""'
    parts: list[str] = []
    for tok in q.split():
        tok = tok.strip()
        if not tok:
            continue
        parts.append('"' + tok.replace('"', '""') + '"')
    return " ".join(parts) if parts else '""'
