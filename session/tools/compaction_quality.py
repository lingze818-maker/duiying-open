"""压缩质量量尺（规格 C7）——数字与路径的召回。纯函数、纯本地、零外部依赖。

分母：被压缩原文中去重后的数字串与文件路径。分子：在摘要（或状态块）中作为同样的数字串或
路径出现的——按边界认，不做子串包含（原文的 ``8`` 不被摘要里的 ``18`` 算命中）。
召回 = 分子 / 分母。``RECALL_THRESHOLD`` 是验收线（冻结样本上不得低于它），不是线上拦截：
线上压缩不因此被拒。

口径（切分有歧义，写在这里，改口径要连同冻结样本一起校准）：

- 数字串：连续数字，可含 ``.`` ``-`` ``:`` 连接的数字段——小数、版本号、日期、时刻整体算一个
  （``1.2.3``、``2026-12-05``、``09:30``）。千分位逗号不并入（``131,072`` 算 ``131`` 与 ``072``）。
- 文件路径：由 ``/`` 或 ``\\`` 连接的至少两段，可带盘符、``~/`` 或开头的 ``/``。段里不含空白与
  常见标点，所以句末的句号不算路径的一部分。两段都短、又没有扩展名或数字的（``是/否``、
  ``I/O``）不算路径。大小写、全半角不归一——逐字相等才算召回。
- 路径里的数字不另算：``/logs/2026-12-05/a.log`` 是一项路径，不再拆出 ``2026-12-05``。
"""

from __future__ import annotations

import json
import re
from typing import Any

RECALL_THRESHOLD = 0.95

_NUMBER = re.compile(r"(?<!\d)\d+(?:[.\-:]\d+)*(?!\d)")
_SEGMENT = r"[^\s/\\,;!?()\[\]{}<>\"'，。；：！？、（）【】「」『』《》“”‘’…—]+"
_PATH = re.compile(rf"(?<![\w.\-/])(?:[A-Za-z]:[\\/]|~/|/)?{_SEGMENT}(?:[\\/]{_SEGMENT})+")
_PATH_SEGMENT_MARK = re.compile(r"[._\-0-9]")


def _looks_like_path(token: str) -> bool:
    """三段以上，或者有扩展名、下划线、连字符、数字，或者够长——才算文件路径。"""
    segments = [s for s in re.split(r"[\\/]", token.lstrip("/~")) if s and not re.fullmatch(r"[A-Za-z]:", s)]
    if len(segments) >= 3:
        return True
    return sum(len(s) for s in segments) >= 8 or any(_PATH_SEGMENT_MARK.search(s) for s in segments)


def extract_recall_terms(text: str) -> list[str]:
    """文本里去重后的数字串与文件路径，按首次出现的顺序。

    先取路径，再把路径从文本里挖掉抽数字：路径里的日期、编号已经随路径计入，不另算——
    否则分母被它们稀释，关键数字漏了召回也下不来。
    """
    seen: dict[str, None] = {}

    def _take_path(match: re.Match[str]) -> str:
        token = match.group(0)
        if _looks_like_path(token):
            seen.setdefault(token)
            return " "
        return token

    rest = _PATH.sub(_take_path, text)
    for match in _NUMBER.finditer(rest):
        seen.setdefault(match.group(0))
    return list(seen)


def _argument_values(value: Any) -> list[str]:
    """工具参数里的值：字符串原样，数字转成文本。键名不算内容。"""
    if isinstance(value, str):
        return [value]
    if isinstance(value, bool) or value is None:
        return []
    if isinstance(value, (int, float)):
        return [str(value)]
    if isinstance(value, dict):
        return [text for item in value.values() for text in _argument_values(item)]
    if isinstance(value, list):
        return [text for item in value for text in _argument_values(item)]
    return []


def _tool_call_text(arguments: Any) -> str:
    """工具调用的参数。参数是 JSON 字符串时先解析：原样拿转义串去切，`\\n` 会被当成路径分隔符。"""
    if not isinstance(arguments, str):
        return json.dumps(arguments, ensure_ascii=False)
    try:
        parsed = json.loads(arguments) if arguments.strip() else {}
    except json.JSONDecodeError:
        return arguments
    return " ".join(_argument_values(parsed))


def source_text(messages: list[dict[str, Any]]) -> str:
    """被压缩的原文：消息正文、工具调用的参数、工具响应，都在里面。"""
    parts: list[str] = []
    for m in messages:
        content = m.get("content")
        if isinstance(content, str) and content:
            parts.append(content)
        for call in m.get("tool_calls") or []:
            parts.append(_tool_call_text((call.get("function") or {}).get("arguments")))
    return "\n".join(parts)


def number_path_recall(source: str, summary: str) -> dict[str, Any]:
    """数字与路径的召回。原文里没有数字与路径时召回记 1.0。

    按边界认，不做子串包含：摘要里的项也照同一套口径切出来，与原文的项逐字相等才算召回。
    裸子串会让量尺变软——原文的 ``8`` 被摘要的 ``18`` 算成命中，漏了关键数字也能过线。
    """
    terms = extract_recall_terms(source)
    recalled = set(extract_recall_terms(summary))
    missing = [term for term in terms if term not in recalled]
    hit = len(terms) - len(missing)
    return {
        "total": len(terms),
        "hit": hit,
        "missing": missing,
        "recall": hit / len(terms) if terms else 1.0,
    }


def passes_recall(result: dict[str, Any]) -> bool:
    return result["recall"] >= RECALL_THRESHOLD
