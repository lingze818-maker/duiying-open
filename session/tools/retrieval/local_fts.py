"""检索 v1：SQLite FTS5(trigram) + 小节打分 + RRF 融合。"""

from __future__ import annotations

import sqlite3
from collections import defaultdict
from pathlib import Path

from tools.index_roots import skill_index_roots
from tools.memory_sections import QUERY_ALIASES, _section_score, split_sections

ROOT = Path(__file__).resolve().parent.parent.parent
INDEX_DIR = ROOT / "data" / "retrieval"
INDEX_PATH = INDEX_DIR / "memory_v1.sqlite"


def _search_roots() -> list[Path]:
    return [entry["path"] for entry in skill_index_roots() if entry["path"].is_dir()]


SEARCH_ROOTS = _search_roots()
RRF_K = 60


def _layer_from_rel(rel: str) -> str:
    return rel


def _iter_source_files() -> list[Path]:
    files: list[Path] = []
    seen: set[Path] = set()
    for root in _search_roots():
        if not root.is_dir():
            continue
        for path in sorted(root.rglob("*.md")):
            if path in seen:
                continue
            seen.add(path)
            files.append(path)
    return files


def _newest_source_mtime() -> float:
    mtimes = [p.stat().st_mtime for p in _iter_source_files() if p.is_file()]
    return max(mtimes) if mtimes else 0.0


def _connect() -> sqlite3.Connection:
    INDEX_DIR.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(INDEX_PATH)
    conn.row_factory = sqlite3.Row
    return conn


def ensure_index(force: bool = False) -> None:
    newest = _newest_source_mtime()
    conn = _connect()
    try:
        try:
            row = conn.execute("SELECT value FROM meta WHERE key='source_mtime'").fetchone()
            indexed_mtime = float(row["value"]) if row else 0.0
        except sqlite3.OperationalError:
            indexed_mtime = 0.0
        if not force and indexed_mtime >= newest and newest > 0:
            return
        _rebuild(conn, newest)
    finally:
        conn.close()


def _rebuild(conn: sqlite3.Connection, source_mtime: float) -> None:
    conn.executescript(
        """
        DROP TABLE IF EXISTS memory_fts;
        DROP TABLE IF EXISTS chunks;
        DROP TABLE IF EXISTS meta;
        CREATE TABLE chunks (
            id INTEGER PRIMARY KEY,
            rel_path TEXT NOT NULL,
            layer TEXT NOT NULL,
            section_title TEXT NOT NULL,
            content TEXT NOT NULL
        );
        CREATE VIRTUAL TABLE memory_fts USING fts5(
            section_title,
            content,
            content='chunks',
            content_rowid='id',
            tokenize='trigram'
        );
        CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        """
    )
    inserts: list[tuple[str, str, str, str]] = []
    for path in _iter_source_files():
        try:
            text = path.read_text(encoding="utf-8")
        except OSError:
            continue
        rel = path.name
        for root in _search_roots():
            try:
                rel = str(path.relative_to(root))
                break
            except ValueError:
                continue
        layer = _layer_from_rel(rel)
        for title, body in split_sections(text):
            full = f"## {title}\n\n{body}".strip()
            if not full:
                continue
            inserts.append((rel, layer, title, full))

    for rel, layer, title, full in inserts:
        cur = conn.execute(
            "INSERT INTO chunks(rel_path, layer, section_title, content) VALUES (?,?,?,?)",
            (rel, layer, title, full),
        )
        conn.execute(
            "INSERT INTO memory_fts(rowid, section_title, content) VALUES (?,?,?)",
            (cur.lastrowid, title, full),
        )

    conn.execute(
        "INSERT OR REPLACE INTO meta(key, value) VALUES ('source_mtime', ?)",
        (str(source_mtime),),
    )
    conn.commit()


def expand_query(query: str) -> list[str]:
    q = query.strip()
    out = [q] if q else []
    for alias, canonical in QUERY_ALIASES.items():
        if alias in q and canonical not in out:
            out.append(canonical)
    if q in QUERY_ALIASES.values():
        pass
    for alias, canonical in QUERY_ALIASES.items():
        if canonical == q and alias not in out:
            out.append(alias)
    return out[:4]


from tools.retrieval.fts_util import fts_match_query


def _fts_rank(conn: sqlite3.Connection, query: str, limit: int = 15) -> list[int]:
    if len(query.strip()) < 2:
        return []
    try:
        rows = conn.execute(
            """
            SELECT rowid FROM memory_fts
            WHERE memory_fts MATCH ?
            ORDER BY bm25(memory_fts)
            LIMIT ?
            """,
            (fts_match_query(query), limit),
        ).fetchall()
        return [int(r["rowid"]) for r in rows]
    except sqlite3.OperationalError:
        return []


def _section_rank(conn: sqlite3.Connection, query: str, limit: int = 15) -> list[tuple[int, int]]:
    ranked: list[tuple[int, int]] = []
    rows = conn.execute("SELECT id, section_title, content FROM chunks").fetchall()
    for row in rows:
        score = _section_score(query, row["section_title"], row["content"])
        if score > 0:
            ranked.append((int(row["id"]), score))
    ranked.sort(key=lambda x: x[1], reverse=True)
    return ranked[:limit]


def hybrid_search_ids(conn: sqlite3.Connection, query: str) -> list[tuple[int, float]]:
    rrf: dict[int, float] = defaultdict(float)
    for q in expand_query(query):
        for rank, rowid in enumerate(_fts_rank(conn, q)):
            rrf[rowid] += 1.0 / (RRF_K + rank + 1)
        for rank, (rowid, _) in enumerate(_section_rank(conn, q)):
            rrf[rowid] += 1.0 / (RRF_K + rank + 1)
    if not rrf:
        return []
    return sorted(rrf.items(), key=lambda x: x[1], reverse=True)


def search_local(
    query: str,
    *,
    max_sections: int = 3,
    max_chars: int = 2000,
) -> tuple[str, bool]:
    q = query.strip()
    if not q:
        return "错误：query 不能为空。", False

    ensure_index()
    conn = _connect()
    try:
        ranked = hybrid_search_ids(conn, q)
        if not ranked:
            return (
                f"未在记忆库中找到与「{q}」相关的小节。"
                "可换更短的关键词，或用 read_memory 读全文。",
                False,
            )

        lines = [f"# 搜索「{q}」· FTS+小节混合检索（RRF），前 {min(len(ranked), max_sections)} 处", ""]
        total = len(lines[0])
        used = 0
        for rowid, _score in ranked:
            if used >= max_sections:
                break
            row = conn.execute(
                "SELECT rel_path, section_title, content FROM chunks WHERE id=?",
                (rowid,),
            ).fetchone()
            if not row:
                continue
            chunk = f"## {row['rel_path']} › {row['section_title']}\n\n{row['content']}"
            if total + len(chunk) > max_chars:
                if used == 0:
                    chunk = chunk[: max_chars - 200] + "\n\n…（已截断）"
                else:
                    break
            lines.append(chunk)
            lines.append("")
            total += len(chunk)
            used += 1
        lines.append("需要更多细节可用 read_memory 指定 target + section。")
        return "\n".join(lines), True
    finally:
        conn.close()
