"""事件去重。公开层只做空摘要和完全重复，不带私人语料过滤。"""

from __future__ import annotations

import sqlite3


def is_noise_event(summary: str, body: str = "", *, event_type: str = "") -> bool:
    del body, event_type
    return len((summary or "").strip()) < 2


def is_duplicate_in_db(conn: sqlite3.Connection, summary: str, body: str = "") -> bool:
    row = conn.execute(
        "SELECT 1 FROM events WHERE summary=? AND body=? LIMIT 1",
        (summary, body),
    ).fetchone()
    return row is not None
