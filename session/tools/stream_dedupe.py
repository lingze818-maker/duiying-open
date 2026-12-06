"""流式/成稿后去掉末尾同一段落反复粘贴（DeepSeek 长描写 loop 常见）。"""

from __future__ import annotations


def _smallest_period(t: str) -> int | None:
    """全文最小周期（经典 (t+t).find(t,1) 技巧）；非周期文本返回 None。"""
    idx = (t + t).find(t, 1)
    return idx if 0 < idx < len(t) else None


def collapse_repeated_tail(text: str, min_chars: int = 36) -> str:
    """若文末同一块重复 ≥2 次，只保留一块。例：ABCABCABC → ABC。"""
    t = (text or "")
    if len(t) < min_chars * 2:
        return t
    # 整除全重复折叠（docstring 语义 ABCABCABC→ABC）：先求真正的最小周期，
    # 再对齐 min_chars 门槛——周期 ≥门槛 → 折叠到最小周期（精确语义）；
    # 周期 <门槛（小碎片高频循环，如 "XY"*54）→ 保留门槛以上的最小周期倍数
    # （压缩语义稳定，不为凑门槛破坏信息粒度）。
    p = _smallest_period(t)
    if p is not None:
        if p >= min_chars:
            return t[:p]
        mult = -(-min_chars // p)  # ceil
        return t[: p * mult]
    # 无整除重复 → 走原尾部贪心（正文+尾部粘贴场景）
    for size in range(len(t) // 2, min_chars - 1, -1):
        block = t[-size:]
        pos = len(t)
        count = 0
        while pos >= size and t[pos - size : pos] == block:
            count += 1
            pos -= size
        if count >= 2:
            return t[: pos + size]
    return t
