"""逐字 log 分块：按标题/段落切，避免整文件灌入检索。"""

from __future__ import annotations

import re

MAX_CHUNK = 720


def split_log_chunks(text: str) -> list[tuple[str, str]]:
    """返回 (标题/位置, 正文)。"""
    text = text.strip()
    if not text:
        return []

    parts = re.split(r"(?m)^##\s+", text)
    sections: list[tuple[str, str]] = []
    if parts[0].strip():
        sections.append(("开头", parts[0].strip()))
    for part in parts[1:]:
        if not part.strip():
            continue
        lines = part.split("\n", 1)
        title = lines[0].strip()
        body = lines[1].strip() if len(lines) > 1 else ""
        sections.extend(_split_long(title, body))

    if not sections:
        sections.extend(_split_long("全文", text))
    return sections


def _split_long(title: str, body: str) -> list[tuple[str, str]]:
    body = body.strip()
    if not body:
        return []
    if len(body) <= MAX_CHUNK:
        return [(title, body)]

    out: list[tuple[str, str]] = []
    paras = [p.strip() for p in re.split(r"\n\s*\n", body) if p.strip()]
    buf: list[str] = []
    buf_len = 0
    part = 1
    for para in paras:
        if buf_len + len(para) > MAX_CHUNK and buf:
            out.append((f"{title} · 片段{part}", "\n\n".join(buf)))
            part += 1
            buf = [para]
            buf_len = len(para)
        else:
            buf.append(para)
            buf_len += len(para) + 2
    if buf:
        label = title if part == 1 else f"{title} · 片段{part}"
        out.append((label, "\n\n".join(buf)))
    return out
