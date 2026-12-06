"""把最近几轮对话拼成检索范围。"""

from __future__ import annotations

import re
from typing import Any

CONTINUATION_HINTS = (
    "继续", "接着", "刚才", "上面", "之前", "前面", "刚刚", "再说", "还有",
    "那个", "这项", "这件", "再来", "再查", "再搜", "再翻", "然后呢", "后来",
    "往下", "展开", "细说", "补充",
)

_KEYWORD = re.compile(r"[\u4e00-\u9fff]{2,}|[A-Za-z][A-Za-z0-9_\-]{1,}")

DEFAULT_MAX_USER_TURNS = 4
DEFAULT_ASSISTANT_TAIL = 240


def extract_search_keywords(text: str) -> list[str]:
    seen: set[str] = set()
    out: list[str] = []
    for match in _KEYWORD.finditer(text or ""):
        word = match.group(0)
        if word in seen:
            continue
        seen.add(word)
        out.append(word)
        if len(out) >= 8:
            break
    return out


def _user_turns(dialog: list[dict[str, Any]]) -> list[str]:
    out: list[str] = []
    for message in dialog:
        if message.get("role") != "user":
            continue
        text = (message.get("content") or "").strip()
        if text:
            out.append(text)
    return out


def _last_assistant_snippet(dialog: list[dict[str, Any]], max_chars: int) -> str:
    for message in reversed(dialog):
        if message.get("role") != "assistant":
            continue
        text = (message.get("content") or "").strip()
        if text:
            return text[:max_chars]
    return ""


def is_continuation_message(text: str) -> bool:
    stripped = text.strip()
    if not stripped:
        return False
    if any(hint in stripped for hint in CONTINUATION_HINTS):
        return True
    return len(stripped) <= 8 and not extract_search_keywords(stripped)


def merge_search_keywords(*texts: str, limit: int = 4) -> list[str]:
    seen: set[str] = set()
    out: list[str] = []
    for text in texts:
        if not text:
            continue
        for word in extract_search_keywords(text):
            if word in seen:
                continue
            seen.add(word)
            out.append(word)
            if len(out) >= limit:
                return out
    return out


def build_retrieval_scope(
    dialog: list[dict[str, Any]],
    *,
    max_user_turns: int = DEFAULT_MAX_USER_TURNS,
    assistant_tail_chars: int = DEFAULT_ASSISTANT_TAIL,
) -> dict[str, Any]:
    turns = _user_turns(dialog)
    latest = turns[-1] if turns else ""
    prior = turns[-max_user_turns - 1 : -1] if len(turns) > 1 else []
    continuation = is_continuation_message(latest) if latest else False
    assistant = _last_assistant_snippet(dialog, assistant_tail_chars) if continuation else ""
    blob_parts = [*prior, latest]
    if assistant:
        blob_parts.append(assistant)
    return {
        "latest": latest,
        "prior_turns": prior,
        "prior_blob": "\n".join(prior),
        "search_blob": "\n".join(part for part in blob_parts if part),
        "assistant_snippet": assistant,
        "continuation": continuation,
    }


def keywords_for_scope(scope: dict[str, Any], *, limit: int = 4) -> list[str]:
    words = merge_search_keywords(
        scope.get("latest") or "",
        scope.get("prior_blob") or "",
        scope.get("assistant_snippet") or "",
        limit=limit,
    )
    if words:
        return words
    latest = scope.get("latest") or ""
    if latest:
        return [latest[:40]]
    return []
