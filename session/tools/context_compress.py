"""长对话上下文压缩 — 保留 system/召回 + 最近 N 轮，旧轮变摘要。"""

from __future__ import annotations

import math
from dataclasses import asdict, dataclass
from typing import Any

ROLE_LABEL = {"user": "用户", "assistant": "对影", "system": "系统", "tool": "工具"}
DEFAULT_NUDGE_THRESHOLD = 0.80
DEFAULT_COMPRESS_THRESHOLD = 0.85


def resolve_nudge_threshold(cfg: dict[str, Any] | None) -> tuple[float, bool]:
    """提醒线取多少，以及它是不是给兜底线让过路。

    显式配置了就用配置的值（合不合法另由 ``threshold_error`` 说）。没配置时默认 0.80；
    默认值不低于兜底线的话，按兜底线的九成取——提醒窗口得留在兜底线以下。既有部署可能把
    兜底线配在 0.80 以下，又从没配过提醒线，不能让它们升级之后提醒悄悄变成零。
    """

    cfg = cfg or {}
    try:
        compress = float(cfg.get("compress_threshold", DEFAULT_COMPRESS_THRESHOLD))
    except (TypeError, ValueError):
        compress = float("nan")  # 配置本身坏了：这里不报，threshold_error 会报
    raw = cfg.get("nudge_threshold")
    if raw is not None:
        try:
            return float(raw), False
        except (TypeError, ValueError):
            return DEFAULT_NUDGE_THRESHOLD, False
    if not math.isfinite(compress) or compress <= 0:
        return DEFAULT_NUDGE_THRESHOLD, False
    if DEFAULT_NUDGE_THRESHOLD < compress:
        return DEFAULT_NUDGE_THRESHOLD, False
    value = round(compress * 0.9, 4)
    return value, True


def threshold_error(cfg: dict[str, Any] | None) -> str | None:
    """两道阈值的配置对不对：对返回 None，不对返回一句说明。

    兜底线自身得是有限数字（它不是数字的话，旧代码同样会在取限额时崩）。
    提醒线只管显式配置了的：必须为正、且低于兜底线——配反了的话机械兜底先触发，压完的估算
    落不进提醒窗口，提醒就成了零，而且不报任何错。没配置的提醒线由 ``resolve_nudge_threshold``
    给兜底线让路，不在这里拦：那是一个用户从没配过的值，不能拿它的默认值去拒绝一个既有部署。
    """

    cfg = cfg or {}
    try:
        compress = float(cfg.get("compress_threshold", DEFAULT_COMPRESS_THRESHOLD))
    except (TypeError, ValueError):
        return "context.compress_threshold 必须是数字"
    if not math.isfinite(compress):
        return f"context.compress_threshold 必须是有限数字（现为 {compress}）"
    if compress <= 0:
        # 兜底线 <= 0 时 budget_limit 也是 0/负数，任何非空会话都会触发机械兜底，
        # 提醒窗口与阈值错开一起失效，而且不报任何配置错——这里直接拒绝启动
        return f"context.compress_threshold 必须大于 0（现为 {compress}）"
    raw = cfg.get("nudge_threshold")
    if raw is None:
        return None
    try:
        nudge = float(raw)
    except (TypeError, ValueError):
        return "context.nudge_threshold 必须是数字（不配就留空，或删掉这一行）"
    if not math.isfinite(nudge) or nudge <= 0:
        return f"context.nudge_threshold 必须是大于 0 的有限数字（现为 {nudge}）"
    if nudge >= compress:
        return (
            f"context.nudge_threshold（{nudge}）必须小于 context.compress_threshold（{compress}）："
            "提醒线不低于兜底线时，兜底先触发，提醒窗口为零"
        )
    return None


@dataclass
class CompressionInfo:
    compressed: bool
    dropped_turns: int = 0
    est_tokens_before: int = 0
    est_tokens_after: int = 0
    kept_recent: int = 0

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


def estimate_tokens(messages: list[dict[str, Any]], *, chars_per_token: float = 2.0) -> int:
    total_chars = 0
    for m in messages:
        content = m.get("content") or ""
        if isinstance(content, str):
            total_chars += len(content)
        tool_calls = m.get("tool_calls")
        if tool_calls:
            total_chars += len(str(tool_calls))
    return int(total_chars / chars_per_token)


def _message_units(dialog: list[dict[str, Any]]) -> list[list[dict[str, Any]]]:
    """tool_calls 与其 tool 响应作为原子单元，禁止拆散。"""
    units: list[list[dict[str, Any]]] = []
    i = 0
    while i < len(dialog):
        m = dialog[i]
        if m.get("role") == "assistant" and m.get("tool_calls"):
            unit = [m]
            i += 1
            while i < len(dialog) and dialog[i].get("role") == "tool":
                unit.append(dialog[i])
                i += 1
            units.append(unit)
        else:
            units.append([m])
            i += 1
    return units


def _units_to_rounds(units: list[list[dict[str, Any]]]) -> list[list[list[dict[str, Any]]]]:
    """一轮 = 从 user 到 assistant 正文（含中间 tool 单元）。"""
    rounds: list[list[list[dict[str, Any]]]] = []
    current: list[list[dict[str, Any]]] = []
    for unit in units:
        current.append(unit)
        head = unit[0]
        if head.get("role") == "assistant" and not head.get("tool_calls"):
            rounds.append(current)
            current = []
    if current:
        rounds.append(current)
    return rounds


def _keep_recent_units(
    units: list[list[dict[str, Any]]],
    keep_recent: int,
) -> tuple[list[list[dict[str, Any]]], list[list[dict[str, Any]]], int]:
    """keep_recent = 保留最近几轮对话。返回 (old_units, recent_units, dropped_rounds)。"""
    if keep_recent <= 0 or not units:
        return [], units, 0
    rounds = _units_to_rounds(units)
    if len(rounds) <= keep_recent:
        return [], units, 0
    old_rounds = rounds[:-keep_recent]
    recent_rounds = rounds[-keep_recent:]
    old_units = [u for rnd in old_rounds for u in rnd]
    recent_units = [u for rnd in recent_rounds for u in rnd]
    return old_units, recent_units, len(old_rounds)


def build_digest(
    messages: list[dict[str, Any]],
    *,
    max_chars_per_turn: int = 400,
    max_total_chars: int = 8000,
) -> str:
    lines: list[str] = []
    total = 0
    for m in messages:
        role = ROLE_LABEL.get(str(m.get("role", "")), str(m.get("role", "")))
        text = (m.get("content") or "").strip().replace("\n", " ")
        if not text and m.get("tool_calls"):
            text = "（调用了工具）"
        if len(text) > max_chars_per_turn:
            text = text[:max_chars_per_turn] + "…"
        line = f"- **{role}**：{text}"
        if total + len(line) > max_total_chars:
            lines.append("- …（更早对话已省略）")
            break
        lines.append(line)
        total += len(line)
    return "\n".join(lines)


def compress_context(
    messages: list[dict[str, Any]],
    cfg: dict[str, Any] | None = None,
) -> tuple[list[dict[str, Any]], CompressionInfo]:
    cfg = cfg or {}
    if not cfg.get("enabled", True):
        est = estimate_tokens(messages, chars_per_token=float(cfg.get("chars_per_token", 2.0)))
        return messages, CompressionInfo(compressed=False, est_tokens_before=est, est_tokens_after=est)

    max_tokens = int(cfg.get("max_tokens", 120_000))
    threshold = float(cfg.get("compress_threshold", 0.85))
    keep_recent = int(cfg.get("keep_recent", 3))
    chars_per_token = float(cfg.get("chars_per_token", 2.0))
    digest_max_per_turn = int(cfg.get("digest_max_chars_per_turn", 400))
    digest_max_total = int(cfg.get("digest_max_total_chars", 8000))

    est_before = estimate_tokens(messages, chars_per_token=chars_per_token)
    limit = int(max_tokens * threshold)
    if est_before <= limit:
        return messages, CompressionInfo(
            compressed=False,
            est_tokens_before=est_before,
            est_tokens_after=est_before,
        )

    systems = [m for m in messages if m.get("role") == "system"]
    dialog = [m for m in messages if m.get("role") != "system"]
    old_units, recent_units, dropped_rounds = _keep_recent_units(_message_units(dialog), keep_recent)
    if not old_units:
        return messages, CompressionInfo(
            compressed=False,
            est_tokens_before=est_before,
            est_tokens_after=est_before,
        )

    old_flat = [m for unit in old_units for m in unit]
    recent_flat = [m for unit in recent_units for m in unit]
    digest = build_digest(
        old_flat,
        max_chars_per_turn=digest_max_per_turn,
        max_total_chars=digest_max_total,
    )
    digest_block = (
        "## [对话摘要 · 已压缩]\n\n"
        "以下是更早对话的压缩摘要，细节以最近几轮为准。\n\n"
        + digest
    )

    if systems:
        merged = dict(systems[0])
        merged["content"] = systems[0].get("content", "") + "\n\n---\n\n" + digest_block
        for extra in systems[1:]:
            merged["content"] += "\n\n---\n\n" + (extra.get("content") or "")
        new_messages: list[dict[str, Any]] = [merged, *recent_flat]
    else:
        new_messages = [{"role": "system", "content": digest_block}, *recent_flat]

    est_after = estimate_tokens(new_messages, chars_per_token=chars_per_token)
    return new_messages, CompressionInfo(
        compressed=True,
        dropped_turns=dropped_rounds,
        est_tokens_before=est_before,
        est_tokens_after=est_after,
        kept_recent=len(recent_units),
    )


def context_usage(
    messages: list[dict[str, Any]],
    cfg: dict[str, Any] | None = None,
    *,
    compression: CompressionInfo | None = None,
) -> dict[str, Any]:
    """返回当前消息的估算用量与预算对比（供 health / SSE meta）。

    压缩前、压缩后各一组数，同一个 estimate_tokens 算：``est_tokens`` 这组是机械兜底
    **之后**的估算，``near_limit`` 只读它——兜底已经把量压下去的那一轮不提醒，压不动
    的才提醒；``est_tokens_before`` 这组是兜底之前的，取自调用方传入的 ``compression``。
    不传 ``compression`` 时两组相同。两道阈值都先取整数限额再比较，不比比值。
    """
    cfg = cfg or {}
    max_tokens = int(cfg.get("max_tokens", 120_000))
    model_max = int(cfg.get("model_max_tokens", 1_000_000))
    threshold = float(cfg.get("compress_threshold", DEFAULT_COMPRESS_THRESHOLD))
    nudge_threshold, _derived = resolve_nudge_threshold(cfg)
    chars_per_token = float(cfg.get("chars_per_token", 2.0))
    est = estimate_tokens(messages, chars_per_token=chars_per_token)
    est_before = int(compression.est_tokens_before) if compression is not None else est
    budget_limit = int(max_tokens * threshold)
    nudge_limit = int(max_tokens * nudge_threshold)
    pct = round(est / max_tokens * 100, 1) if max_tokens else 0.0
    pct_before = round(est_before / max_tokens * 100, 1) if max_tokens else 0.0
    return {
        "est_tokens": est,
        "est_tokens_before": est_before,
        "budget_tokens": max_tokens,
        "budget_limit": budget_limit,
        "nudge_limit": nudge_limit,
        "model_max_tokens": model_max,
        "chars_per_token": chars_per_token,
        "pct_of_budget": pct,
        "pct_of_budget_before": pct_before,
        "near_limit": est >= nudge_limit,
    }
