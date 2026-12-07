"""事件层：Ollama 抽取 + SQLite/FTS5 索引（与 Skill / 逐字分离）。"""

from tools.events.config import events_enabled
from tools.events.ingest import schedule_turn_extract
from tools.events.search import get_event, search_events

__all__ = [
    "events_enabled",
    "schedule_turn_extract",
    "search_events",
    "get_event",
]
