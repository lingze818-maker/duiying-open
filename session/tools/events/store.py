"""事件 SQLite + FTS5 存储。"""

from __future__ import annotations

import json
import sqlite3
from datetime import datetime
from pathlib import Path
from typing import Any

from tools.events.config import EVENT_TYPE_LABEL, db_path, events_enabled, normalize_event_type
from tools.events.dedup import is_duplicate_in_db, is_noise_event
from tools.retrieval.fts_util import fts_match_query

def _connect() -> sqlite3.Connection:
    path = db_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(path)
    conn.row_factory = sqlite3.Row
    return conn


def ensure_events_db() -> dict[str, Any]:
    if not events_enabled():
        return {"enabled": False, "chunks": 0}
    conn = _connect()
    try:
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS events (
                id INTEGER PRIMARY KEY,
                event_type TEXT NOT NULL,
                summary TEXT NOT NULL,
                body TEXT NOT NULL DEFAULT '',
                source_turn TEXT,
                occurred_at TEXT,
                created_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS entities (
                id INTEGER PRIMARY KEY,
                name TEXT NOT NULL UNIQUE,
                kind TEXT NOT NULL DEFAULT 'concept'
            );
            CREATE TABLE IF NOT EXISTS event_entities (
                event_id INTEGER NOT NULL,
                entity_id INTEGER NOT NULL,
                PRIMARY KEY (event_id, entity_id)
            );
            CREATE VIRTUAL TABLE IF NOT EXISTS events_fts USING fts5(
                summary,
                body,
                event_type,
                tokenize='trigram'
            );
            """
        )
        count = conn.execute("SELECT COUNT(*) FROM events").fetchone()[0]
        conn.commit()
        return {"enabled": True, "events": int(count), "db": str(db_path())}
    finally:
        conn.close()


def _upsert_entity(conn: sqlite3.Connection, name: str) -> int:
    n = name.strip()
    if not n:
        return 0
    conn.execute(
        "INSERT OR IGNORE INTO entities(name, kind) VALUES (?, 'concept')",
        (n,),
    )
    row = conn.execute("SELECT id FROM entities WHERE name=?", (n,)).fetchone()
    return int(row["id"]) if row else 0


def insert_events(
    items: list[dict[str, Any]],
    *,
    source_turn: str = "",
) -> int:
    if not items:
        return 0
    conn = _connect()
    inserted = 0
    now = datetime.now().isoformat(timespec="seconds")
    try:
        for item in items:
            etype = normalize_event_type(str(item.get("type", "")))
            summary = str(item.get("summary", "")).strip()[:30]
            body = str(item.get("body", "") or "").strip()[:120]
            if not summary:
                continue
            if is_noise_event(summary, body, event_type=etype):
                continue
            if is_duplicate_in_db(conn, summary, body):
                continue
            occurred = str(item.get("occurred_at", "") or "").strip() or None
            cur = conn.execute(
                """
                INSERT INTO events(event_type, summary, body, source_turn, occurred_at, created_at)
                VALUES (?, ?, ?, ?, ?, ?)
                """,
                (etype, summary, body, source_turn[:500], occurred, now),
            )
            eid = int(cur.lastrowid)
            conn.execute(
                "INSERT INTO events_fts(rowid, summary, body, event_type) VALUES (?, ?, ?, ?)",
                (eid, summary, body, etype),
            )
            for ent in item.get("entities") or []:
                eid_ent = _upsert_entity(conn, str(ent))
                if eid_ent:
                    conn.execute(
                        "INSERT OR IGNORE INTO event_entities(event_id, entity_id) VALUES (?, ?)",
                        (eid, eid_ent),
                    )
            inserted += 1
        conn.commit()
        return inserted
    finally:
        conn.close()


def search_events_db(
    query: str,
    *,
    event_type: str | None = None,
    max_hits: int = 5,
    max_chars: int = 2000,
) -> list[dict[str, Any]]:
    q = query.strip()
    if not q:
        return []
    conn = _connect()
    try:
        fts_q = fts_match_query(q)
        if event_type:
            try:
                rows = conn.execute(
                    """
                    SELECT e.id, e.event_type, e.summary, e.body, e.occurred_at, e.created_at
                    FROM events_fts f
                    JOIN events e ON e.id = f.rowid
                    WHERE events_fts MATCH ? AND e.event_type = ?
                    ORDER BY bm25(events_fts)
                    LIMIT ?
                    """,
                    (fts_q, event_type, max_hits),
                ).fetchall()
            except sqlite3.OperationalError:
                rows = []
        else:
            try:
                rows = conn.execute(
                    """
                    SELECT e.id, e.event_type, e.summary, e.body, e.occurred_at, e.created_at
                    FROM events_fts f
                    JOIN events e ON e.id = f.rowid
                    WHERE events_fts MATCH ?
                    ORDER BY bm25(events_fts)
                    LIMIT ?
                    """,
                    (fts_q, max_hits),
                ).fetchall()
            except sqlite3.OperationalError:
                rows = []
        if not rows:
            rows = conn.execute(
                """
                SELECT id, event_type, summary, body, occurred_at, created_at
                FROM events
                WHERE summary LIKE ? OR body LIKE ?
                LIMIT ?
                """,
                (f"%{q}%", f"%{q}%", max_hits),
            ).fetchall()
        out: list[dict[str, Any]] = []
        total = 0
        for row in rows:
            label = EVENT_TYPE_LABEL.get(row["event_type"], row["event_type"])
            chunk = (
                f"## [{label}] #{row['id']} · {row['summary']}\n\n"
                f"{(row['body'] or '').strip()}"
            ).strip()
            if total + len(chunk) > max_chars and out:
                break
            ents = conn.execute(
                """
                SELECT en.name FROM event_entities ee
                JOIN entities en ON en.id = ee.entity_id
                WHERE ee.event_id = ?
                """,
                (row["id"],),
            ).fetchall()
            out.append(
                {
                    "id": int(row["id"]),
                    "event_type": row["event_type"],
                    "summary": row["summary"],
                    "body": row["body"] or "",
                    "occurred_at": row["occurred_at"],
                    "created_at": row["created_at"],
                    "entities": [r["name"] for r in ents],
                    "text": chunk,
                }
            )
            total += len(chunk)
        return out
    finally:
        conn.close()


def get_event_db(event_id: int) -> dict[str, Any] | None:
    conn = _connect()
    try:
        row = conn.execute("SELECT * FROM events WHERE id=?", (event_id,)).fetchone()
        if not row:
            return None
        ents = conn.execute(
            """
            SELECT en.name, en.kind FROM event_entities ee
            JOIN entities en ON en.id = ee.entity_id
            WHERE ee.event_id = ?
            """,
            (event_id,),
        ).fetchall()
        related: list[str] = []
        for ent in ents:
            rel = conn.execute(
                """
                SELECT DISTINCT e.id, e.summary FROM event_entities ee
                JOIN events e ON e.id = ee.event_id
                WHERE ee.entity_id = (
                    SELECT id FROM entities WHERE name=? LIMIT 1
                ) AND e.id != ?
                LIMIT 3
                """,
                (ent["name"], event_id),
            ).fetchall()
            for r in rel:
                related.append(f"#{r['id']} {r['summary'][:60]}")
        label = EVENT_TYPE_LABEL.get(row["event_type"], row["event_type"])
        return {
            "id": int(row["id"]),
            "event_type": row["event_type"],
            "type_label": label,
            "summary": row["summary"],
            "body": row["body"] or "",
            "source_turn": row["source_turn"] or "",
            "occurred_at": row["occurred_at"],
            "created_at": row["created_at"],
            "entities": [{"name": e["name"], "kind": e["kind"]} for e in ents],
            "related_events": related[:6],
        }
    finally:
        conn.close()


def stats() -> dict[str, Any]:
    info = ensure_events_db()
    if not info.get("enabled"):
        return info
    conn = _connect()
    try:
        entities = conn.execute("SELECT COUNT(*) FROM entities").fetchone()[0]
        by_type = conn.execute(
            "SELECT event_type, COUNT(*) AS n FROM events GROUP BY event_type"
        ).fetchall()
        info["entities"] = int(entities)
        info["by_type"] = {r["event_type"]: int(r["n"]) for r in by_type}
        try:
            row = conn.execute("SELECT COUNT(*) FROM workspace_ingest").fetchone()
            info["workspace_files"] = int(row[0]) if row else 0
            last = conn.execute(
                "SELECT created_at FROM events ORDER BY id DESC LIMIT 1"
            ).fetchone()
            if last:
                info["last_event_at"] = str(last["created_at"])
            from tools.events.status_report import recent_events

            info["recent_summaries"] = [
                {"type": e["type_label"], "summary": e["summary"], "at": e["created_at_fmt"]}
                for e in recent_events(5)
            ]
        except sqlite3.OperationalError:
            info["workspace_files"] = 0
        return info
    finally:
        conn.close()
