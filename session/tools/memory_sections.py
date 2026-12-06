"""按 Markdown 小节检索。公开层不带私人主题表。"""

from __future__ import annotations

import re
from pathlib import Path

from tools.memory_tools import MEMORY_DIR, resolve_memory_target

TOPIC_HINTS: list[tuple[list[str], list[str], list[str]]] = []
QUERY_ALIASES: dict[str, str] = {}
STOP_WORDS = frozenset(
    "一下 可以 能不能 是不是 什么 怎么 哪些 多少 有没有 记得 记忆 我们 请问".split()
)


def split_sections(text: str) -> list[tuple[str, str]]:
    parts = re.split(r"(?m)^##\s+", text)
    sections: list[tuple[str, str]] = []
    if parts and parts[0].strip():
        sections.append(("前言", parts[0].strip()))
    for part in parts[1:]:
        if not part.strip():
            continue
        lines = part.split("\n", 1)
        title = lines[0].strip()
        body = lines[1].strip() if len(lines) > 1 else ""
        sections.append((title, body))
    return sections


def has_explicit_memory_topic(text: str) -> bool:
    return bool(topic_layers_for_text(text)) or any(alias in (text or "") for alias in QUERY_ALIASES)


def extract_search_keywords(user_text: str) -> list[str]:
    text = (user_text or "").strip()
    queries: list[str] = []
    for token in re.findall(r"[\u4e00-\u9fffA-Za-z0-9]{2,8}", text):
        if token in STOP_WORDS or any(word in token for word in STOP_WORDS):
            continue
        if token not in queries:
            queries.append(token)
    return queries[:4]


def topic_layers_for_text(text: str) -> list[str]:
    layers: list[str] = []
    for triggers, _sections, targets in TOPIC_HINTS:
        if any(trigger in (text or "") for trigger in triggers):
            for target in targets:
                if target not in layers:
                    layers.append(target)
    return layers


def _section_score(query: str, title: str, body: str) -> int:
    q = query.lower()
    if q in title.lower():
        return 100 + len(q)
    if q in body.lower():
        return 50
    score = 0
    for part in re.findall(r"[\u4e00-\u9fff]{2,}", q):
        if part in title:
            score += 30
        elif part in body:
            score += 10
    return score


def find_sections_in_file(path: Path, query: str, min_score: int = 10) -> list[tuple[str, str, int]]:
    if not path.is_file():
        return []
    ranked: list[tuple[str, str, int]] = []
    for title, body in split_sections(path.read_text(encoding="utf-8")):
        score = _section_score(query, title, body)
        if score >= min_score:
            ranked.append((title, body, score))
    ranked.sort(key=lambda item: item[2], reverse=True)
    return ranked


def read_memory_sections(
    target: str,
    query: str,
    *,
    max_sections: int = 2,
    max_chars: int = 2500,
) -> tuple[str, str]:
    path = resolve_memory_target(target)
    if path is None:
        return f"错误：不允许读取 `{target}`。", f"读取 {target} → 失败"
    if not path.is_file():
        return f"文件不存在：`{target}`", f"读取 {target} → 无文件"
    ranked = find_sections_in_file(path, query)
    if not ranked:
        return f"在 `{target}` 中未找到与「{query}」相关的小节。", f"读取 {target} → 无匹配小节"
    try:
        rel = path.relative_to(MEMORY_DIR)
    except ValueError:
        rel = path.name
    blocks: list[str] = []
    titles: list[str] = []
    total = 0
    for title, body, _score in ranked[:max_sections]:
        chunk = f"## {title}\n\n{body}"
        if total + len(chunk) > max_chars and blocks:
            break
        if len(chunk) > max_chars:
            chunk = chunk[:max_chars] + "\n\n…（小节已截断）"
        blocks.append(chunk)
        titles.append(title)
        total += len(chunk)
    summary = f"读取 {target} §{'、'.join(titles)} → {total} 字"
    header = f"# {target} · 小节 ({rel})\n\n查询：{query}\n"
    return header + "\n\n---\n\n".join(blocks), summary
