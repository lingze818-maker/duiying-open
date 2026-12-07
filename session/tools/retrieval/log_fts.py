"""逐字 log 专用 SQLite FTS 索引（与 Skill / TAM 完全分离）。"""



from __future__ import annotations



import sqlite3

from collections import defaultdict

from datetime import datetime

from pathlib import Path



from tools.memory_sections import QUERY_ALIASES, extract_search_keywords

from tools.retrieval.log_chunks import split_log_chunks

from tools.verbatim_sources import iter_verbatim_files, verbatim_enabled



ROOT = Path(__file__).resolve().parent.parent.parent

INDEX_DIR = ROOT / "data" / "retrieval"

INDEX_PATH = INDEX_DIR / "log_v1.sqlite"

RRF_K = 60

MTIME_EPS = 0.5





def _connect() -> sqlite3.Connection:

    INDEX_DIR.mkdir(parents=True, exist_ok=True)

    conn = sqlite3.connect(INDEX_PATH)

    conn.row_factory = sqlite3.Row

    return conn





def _file_key(label: str, rel_path: str) -> str:

    return f"{label}|{rel_path}"





def _newest_source_mtime() -> float:

    mtimes = [p.stat().st_mtime for p, _, _ in iter_verbatim_files() if p.is_file()]

    return max(mtimes) if mtimes else 0.0





def _schema_ready(conn: sqlite3.Connection) -> bool:

    try:

        conn.execute("SELECT 1 FROM chunks LIMIT 1")

        return True

    except sqlite3.OperationalError:

        return False





def _init_schema(conn: sqlite3.Connection) -> None:

    conn.executescript(

        """

        CREATE TABLE IF NOT EXISTS chunks (

            id INTEGER PRIMARY KEY,

            source_label TEXT NOT NULL,

            rel_path TEXT NOT NULL,

            section_title TEXT NOT NULL,

            content TEXT NOT NULL

        );

        CREATE INDEX IF NOT EXISTS idx_chunks_file ON chunks(source_label, rel_path);

        CREATE VIRTUAL TABLE IF NOT EXISTS log_fts USING fts5(

            section_title,

            content,

            rel_path,

            content='chunks',

            content_rowid='id',

            tokenize='trigram'

        );

        CREATE TABLE IF NOT EXISTS meta (

            key TEXT PRIMARY KEY,

            value TEXT NOT NULL

        );

        CREATE TABLE IF NOT EXISTS file_ingest (

            file_key TEXT PRIMARY KEY,

            source_label TEXT NOT NULL,

            rel_path TEXT NOT NULL,

            mtime REAL NOT NULL,

            chunk_count INTEGER NOT NULL DEFAULT 0,

            ingested_at TEXT NOT NULL

        );

        """

    )





def _needs_migration(conn: sqlite3.Connection) -> bool:

    try:

        n = conn.execute("SELECT COUNT(*) FROM file_ingest").fetchone()[0]

        if n == 0:

            return conn.execute("SELECT COUNT(*) FROM chunks").fetchone()[0] > 0

        return False

    except sqlite3.OperationalError:

        return True





def _current_files() -> dict[str, tuple[Path, str, Path, float]]:

    out: dict[str, tuple[Path, str, Path, float]] = {}

    for path, label, root in iter_verbatim_files():

        if not path.is_file():

            continue

        rel = path.relative_to(root).as_posix()

        try:

            mtime = path.stat().st_mtime

        except OSError:

            continue

        out[_file_key(label, rel)] = (path, label, root, mtime)

    return out





def _diff_files(conn: sqlite3.Connection) -> tuple[list[tuple[Path, str, Path]], list[tuple[str, str]]]:

    current = _current_files()

    try:

        rows = conn.execute("SELECT file_key, mtime FROM file_ingest").fetchall()

    except sqlite3.OperationalError:

        rows = []

    indexed = {str(r["file_key"]): float(r["mtime"]) for r in rows}



    pending: list[tuple[Path, str, Path]] = []

    for key, (path, label, root, mtime) in current.items():

        old = indexed.get(key)

        if old is None or mtime > old + MTIME_EPS:

            pending.append((path, label, root))



    removed: list[tuple[str, str]] = []

    for key in indexed:

        if key not in current:

            label, rel = key.split("|", 1)

            removed.append((label, rel))



    pending.sort(key=lambda t: t[0].stat().st_mtime, reverse=True)

    return pending, removed





def _purge_file(conn: sqlite3.Connection, source_label: str, rel_path: str) -> int:

    rows = conn.execute(

        "SELECT id, section_title, content FROM chunks WHERE source_label=? AND rel_path=?",

        (source_label, rel_path),

    ).fetchall()

    for row in rows:

        conn.execute(

            """

            INSERT INTO log_fts(log_fts, rowid, section_title, content, rel_path)

            VALUES('delete', ?, ?, ?, ?)

            """,

            (row["id"], row["section_title"], row["content"], rel_path),

        )

    conn.execute(

        "DELETE FROM chunks WHERE source_label=? AND rel_path=?",

        (source_label, rel_path),

    )

    return len(rows)





def _index_file(conn: sqlite3.Connection, path: Path, label: str, rel: str) -> int:

    try:

        text = path.read_text(encoding="utf-8")

    except OSError:

        return 0

    inserted = 0

    for title, body in split_log_chunks(text):

        chunk = body.strip()

        if len(chunk) < 12:

            continue

        cur = conn.execute(

            "INSERT INTO chunks(source_label, rel_path, section_title, content) VALUES (?,?,?,?)",

            (label, rel, title, chunk),

        )

        conn.execute(

            "INSERT INTO log_fts(rowid, section_title, content, rel_path) VALUES (?,?,?,?)",

            (cur.lastrowid, title, chunk, rel),

        )

        inserted += 1

    return inserted





def _mark_file_ingested(

    conn: sqlite3.Connection,

    label: str,

    rel: str,

    mtime: float,

    chunk_count: int,

) -> None:

    conn.execute(

        """

        INSERT OR REPLACE INTO file_ingest(file_key, source_label, rel_path, mtime, chunk_count, ingested_at)

        VALUES (?, ?, ?, ?, ?, ?)

        """,

        (

            _file_key(label, rel),

            label,

            rel,

            mtime,

            chunk_count,

            datetime.now().isoformat(timespec="seconds"),

        ),

    )





def _incremental_update(

    conn: sqlite3.Connection,

    pending: list[tuple[Path, str, Path]],

    removed: list[tuple[str, str]],

) -> dict[str, int]:

    purged = 0

    added = 0

    for label, rel in removed:

        purged += _purge_file(conn, label, rel)

        conn.execute("DELETE FROM file_ingest WHERE file_key=?", (_file_key(label, rel),))



    for path, label, root in pending:

        rel = path.relative_to(root).as_posix()

        purged += _purge_file(conn, label, rel)

        n = _index_file(conn, path, label, rel)

        added += n

        try:

            mtime = path.stat().st_mtime

        except OSError:

            mtime = 0.0

        _mark_file_ingested(conn, label, rel, mtime, n)



    conn.execute(

        "INSERT OR REPLACE INTO meta(key, value) VALUES ('source_mtime', ?)",

        (str(_newest_source_mtime()),),

    )

    conn.commit()

    total = conn.execute("SELECT COUNT(*) FROM chunks").fetchone()[0]

    return {

        "chunks": int(total),

        "updated_files": len(pending),

        "removed_files": len(removed),

        "chunks_added": added,

        "chunks_purged": purged,

    }





def log_index_stats() -> dict[str, int | str | bool]:
    """只读统计，供 /api/health 使用；不触发索引更新。"""
    if not verbatim_enabled():
        return {"enabled": False, "chunks": 0}
    conn = _connect()
    try:
        if not _schema_ready(conn):
            return {"enabled": True, "chunks": 0, "mode": "empty", "db": str(INDEX_PATH)}
        chunks = int(conn.execute("SELECT COUNT(*) FROM chunks").fetchone()[0])
        files = int(conn.execute("SELECT COUNT(*) FROM file_ingest").fetchone()[0])
        pending, removed = _diff_files(conn)
        return {
            "enabled": True,
            "chunks": chunks,
            "files": files,
            "pending_files": len(pending),
            "removed_files": len(removed),
            "mode": "pending" if (pending or removed) else "ok",
            "db": str(INDEX_PATH),
        }
    except sqlite3.Error as exc:
        return {"enabled": True, "error": str(exc), "db": str(INDEX_PATH)}
    finally:
        conn.close()


def ensure_log_index(force: bool = False) -> dict[str, int | str]:

    if not verbatim_enabled():

        return {"chunks": 0, "skipped": "verbatim disabled"}

    conn = _connect()

    try:

        if force or not _schema_ready(conn):

            n = _rebuild(conn)

            return {"chunks": n, "rebuilt": 1, "mode": "full", "db": str(INDEX_PATH)}



        _init_schema(conn)



        if _needs_migration(conn):

            n = _rebuild(conn)

            return {"chunks": n, "rebuilt": 1, "mode": "migrate", "db": str(INDEX_PATH)}



        pending, removed = _diff_files(conn)

        if not pending and not removed:

            count = conn.execute("SELECT COUNT(*) FROM chunks").fetchone()[0]

            return {

                "chunks": int(count),

                "rebuilt": 0,

                "mode": "skip",

                "updated_files": 0,

                "removed_files": 0,

                "db": str(INDEX_PATH),

            }



        stats = _incremental_update(conn, pending, removed)

        return {

            **stats,

            "rebuilt": 0,

            "mode": "incremental",

            "db": str(INDEX_PATH),

        }

    finally:

        conn.close()





def _rebuild(conn: sqlite3.Connection) -> int:

    conn.executescript(

        """

        DROP TABLE IF EXISTS log_fts;

        DROP TABLE IF EXISTS chunks;

        DROP TABLE IF EXISTS meta;

        DROP TABLE IF EXISTS file_ingest;

        """

    )

    _init_schema(conn)

    inserted = 0

    for path, label, root in iter_verbatim_files():

        rel = path.relative_to(root).as_posix()

        n = _index_file(conn, path, label, rel)

        inserted += n

        try:

            mtime = path.stat().st_mtime

        except OSError:

            mtime = 0.0

        _mark_file_ingested(conn, label, rel, mtime, n)



    conn.execute(

        "INSERT OR REPLACE INTO meta(key, value) VALUES ('source_mtime', ?)",

        (str(_newest_source_mtime()),),

    )

    conn.commit()

    return inserted





def _expand_query(query: str) -> list[str]:

    q = query.strip()

    out = [q] if q else []

    for alias, canonical in QUERY_ALIASES.items():

        if alias in q and canonical not in out:

            out.append(canonical)

    for alias, canonical in QUERY_ALIASES.items():

        if canonical == q and alias not in out:

            out.append(alias)

    kws = extract_search_keywords(q)

    for k in kws:

        if k not in out:

            out.append(k)

    return out[:6]





from tools.retrieval.fts_util import fts_match_query


def _fts_rank(conn: sqlite3.Connection, query: str, limit: int = 12) -> list[int]:

    if len(query.strip()) < 2:

        return []

    try:

        rows = conn.execute(

            """

            SELECT rowid FROM log_fts

            WHERE log_fts MATCH ?

            ORDER BY bm25(log_fts)

            LIMIT ?

            """,

            (fts_match_query(query), limit),

        ).fetchall()

        return [int(r["rowid"]) for r in rows]

    except sqlite3.OperationalError:

        return []





def _like_rank(conn: sqlite3.Connection, term: str, limit: int = 12) -> list[int]:

    if len(term) < 2:

        return []

    rows = conn.execute(

        """

        SELECT id FROM chunks

        WHERE content LIKE ? OR section_title LIKE ?

        LIMIT ?

        """,

        (f"%{term}%", f"%{term}%", limit),

    ).fetchall()

    return [int(r["id"]) for r in rows]





def hybrid_search_ids(conn: sqlite3.Connection, query: str) -> list[tuple[int, float]]:

    rrf: dict[int, float] = defaultdict(float)

    for q in _expand_query(query):

        for rank, rowid in enumerate(_fts_rank(conn, q)):

            rrf[rowid] += 1.0 / (RRF_K + rank + 1)

        for rank, rowid in enumerate(_like_rank(conn, q)):

            rrf[rowid] += 0.5 / (RRF_K + rank + 1)

    if not rrf:

        return []

    return sorted(rrf.items(), key=lambda x: x[1], reverse=True)





def search_log(

    query: str,

    *,

    max_snippets: int = 3,

    max_chars: int = 1500,

    snippet_max_chars: int = 500,

) -> tuple[str, bool]:

    q = query.strip()

    if not q:

        return "错误：query 不能为空。", False

    if not verbatim_enabled():

        return "错误：逐字检索未启用（config verbatim.enabled）。", False



    ensure_log_index()

    conn = _connect()

    try:

        ranked = hybrid_search_ids(conn, q)

        if not ranked:

            return (

                f"未在逐字库中找到与「{q}」相关的片段。"

                "可换关键词或缩小日期范围。",

                False,

            )



        lines = [

            f"# 逐字搜索「{q}」· 片段检索（上限 {max_chars} 字），前 {min(len(ranked), max_snippets)} 处",

            "",

        ]

        total = len(lines[0])

        used = 0

        for rowid, _score in ranked:

            if used >= max_snippets:

                break

            row = conn.execute(

                "SELECT source_label, rel_path, section_title, content FROM chunks WHERE id=?",

                (rowid,),

            ).fetchone()

            if not row:

                continue

            body = row["content"]

            if len(body) > snippet_max_chars:

                body = body[: snippet_max_chars - 20] + "\n\n…（片段已截断）"

            header = f"## [{row['source_label']}] {row['rel_path']} › {row['section_title']}"

            chunk = f"{header}\n\n{body}"

            if total + len(chunk) > max_chars:

                if used == 0:

                    chunk = chunk[: max_chars - 200] + "\n\n…（已截断）"

                else:

                    break

            lines.append(chunk)

            lines.append("")

            total += len(chunk)

            used += 1

        lines.append("以上为逐字归档片段，引用时请说明出处；Skill 事实仍以 search_memory 为准。")

        return "\n".join(lines), True

    finally:

        conn.close()

