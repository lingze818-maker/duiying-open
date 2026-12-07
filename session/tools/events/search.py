"""search_events / get_event 对外接口。"""

from __future__ import annotations

from tools.events.config import EVENT_TYPE_LABEL, events_enabled, search_limits
from tools.events.store import get_event_db, search_events_db


def search_events(
    query: str,
    *,
    event_type: str | None = None,
) -> tuple[str, bool]:
    if not events_enabled():
        return "错误：事件层未启用（config events.enabled）。", False
    q = (query or "").strip()
    if not q:
        return "错误：缺少 query 参数。", False
    if event_type and event_type not in EVENT_TYPE_LABEL:
        return f"错误：event_type 无效，可选：{', '.join(EVENT_TYPE_LABEL)}", False

    max_hits, max_chars = search_limits()
    hits = search_events_db(q, event_type=event_type, max_hits=max_hits, max_chars=max_chars)
    if not hits:
        return f"未在事件库中找到与「{q}」相关的事件。可换关键词或问具体日期。", False

    lines = [f"# 事件搜索「{q}」· 前 {len(hits)} 条", ""]
    for h in hits:
        label = EVENT_TYPE_LABEL.get(h["event_type"], h["event_type"])
        ents = "、".join(h.get("entities") or [])
        head = f"## [{label}] id={h['id']} · {h['summary']}"
        if ents:
            head += f"（实体：{ents}）"
        body = (h.get("body") or "").strip()
        lines.append(head)
        if body:
            lines.append(body)
        lines.append("")
    lines.append("详情用 get_event(id)；原话仍用 search_log；整理事实用 search_memory。")
    return "\n".join(lines), True


def get_event(event_id: int) -> tuple[str, bool]:
    if not events_enabled():
        return "错误：事件层未启用。", False
    row = get_event_db(event_id)
    if not row:
        return f"未找到事件 id={event_id}。", False
    ents = "、".join(e["name"] for e in row.get("entities") or [])
    lines = [
        f"# 事件 #{row['id']} · [{row['type_label']}]",
        "",
        f"**摘要：** {row['summary']}",
    ]
    if row.get("occurred_at"):
        lines.append(f"**时间：** {row['occurred_at']}")
    if row.get("created_at"):
        lines.append(f"**入库：** {row['created_at']}")
    if ents:
        lines.append(f"**实体：** {ents}")
    if row.get("body"):
        lines.append("")
        lines.append(row["body"])
    if row.get("source_turn"):
        lines.append("")
        lines.append(f"（来源轮次：{row['source_turn']}）")
    rel = row.get("related_events") or []
    if rel:
        lines.append("")
        lines.append("**同实体其它事件：** " + "；".join(rel))
    return "\n".join(lines), True
