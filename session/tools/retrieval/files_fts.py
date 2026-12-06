"""工作区文件 FTS 索引（第四通道 · search_files）。"""

from __future__ import annotations

import re
import shutil
import sqlite3
import subprocess
from collections import defaultdict
from pathlib import Path

from tools.index_roots import files_index_roots, iter_workspace_files
from tools.memory_sections import QUERY_ALIASES, split_sections

ROOT = Path(__file__).resolve().parent.parent.parent
INDEX_DIR = ROOT / "data" / "retrieval"
INDEX_PATH = INDEX_DIR / "files_v1.sqlite"
RRF_K = 60


def _files_cfg() -> dict:
    import yaml

    for name in ("config.yaml", "config.example.yaml"):
        path = ROOT / name
        if path.is_file():
            cfg = yaml.safe_load(path.read_text(encoding="utf-8")) or {}
            return cfg.get("files") or {}
    return {}


def files_index_enabled() -> bool:
    return bool(_files_cfg().get("enabled", False))


def _symbol_fallback_enabled() -> bool:
    return bool(_files_cfg().get("symbol_fallback", True))


def _connect() -> sqlite3.Connection:
    INDEX_DIR.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(INDEX_PATH)
    conn.row_factory = sqlite3.Row
    return conn


def _newest_mtime() -> float:
    mtimes = [p.stat().st_mtime for p, _, _ in iter_workspace_files()]
    return max(mtimes) if mtimes else 0.0


def files_index_stats() -> dict[str, int | str | bool]:
    """只读统计，供 /api/health 使用。"""
    if not files_index_enabled():
        return {"enabled": False, "chunks": 0}
    conn = _connect()
    try:
        count = conn.execute("SELECT COUNT(*) FROM chunks").fetchone()[0]
        return {"enabled": True, "chunks": int(count), "db": str(INDEX_PATH)}
    except sqlite3.OperationalError:
        return {"enabled": True, "chunks": 0, "db": str(INDEX_PATH)}
    finally:
        conn.close()


def ensure_files_index(force: bool = False) -> dict[str, int | str]:
    if not files_index_enabled():
        return {"enabled": False, "chunks": 0}
    newest = _newest_mtime()
    conn = _connect()
    try:
        try:
            row = conn.execute("SELECT value FROM meta WHERE key='source_mtime'").fetchone()
            indexed = float(row["value"]) if row else 0.0
        except sqlite3.OperationalError:
            indexed = 0.0
        if not force and indexed >= newest and newest > 0:
            count = conn.execute("SELECT COUNT(*) FROM chunks").fetchone()[0]
            return {"enabled": True, "chunks": int(count), "rebuilt": 0, "db": str(INDEX_PATH)}
        n = _rebuild(conn, newest)
        return {"enabled": True, "chunks": n, "rebuilt": 1, "db": str(INDEX_PATH)}
    finally:
        conn.close()


def _chunk_text(path: Path, text: str) -> list[tuple[str, str]]:
    if path.suffix.lower() == ".md":
        parts = split_sections(text)
        if len(parts) > 1 or (parts and parts[0][0] != "前言"):
            return [(title, body) for title, body in parts if body.strip() or title.strip()]
    if len(text) <= 4000:
        return [("全文", text)]
    chunks: list[tuple[str, str]] = []
    step = 3500
    for i, start in enumerate(range(0, len(text), step)):
        chunks.append((f"片段{i + 1}", text[start : start + step]))
    return chunks


def _rebuild(conn: sqlite3.Connection, source_mtime: float) -> int:
    conn.executescript(
        """
        DROP TABLE IF EXISTS files_fts;
        DROP TABLE IF EXISTS chunks;
        DROP TABLE IF EXISTS meta;
        CREATE TABLE chunks (
            id INTEGER PRIMARY KEY,
            root_label TEXT NOT NULL,
            rel_path TEXT NOT NULL,
            section_title TEXT NOT NULL,
            content TEXT NOT NULL
        );
        CREATE VIRTUAL TABLE files_fts USING fts5(
            section_title,
            content,
            rel_path,
            root_label,
            content='chunks',
            content_rowid='id',
            tokenize='trigram'
        );
        CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        """
    )
    inserted = 0
    for path, label, root in iter_workspace_files():
        try:
            text = path.read_text(encoding="utf-8", errors="replace")
        except OSError:
            continue
        rel = path.relative_to(root).as_posix()
        for title, body in _chunk_text(path, text):
            chunk = body.strip()
            if len(chunk) < 4:
                continue
            cur = conn.execute(
                "INSERT INTO chunks(root_label, rel_path, section_title, content) VALUES (?,?,?,?)",
                (label, rel, title, chunk),
            )
            conn.execute(
                "INSERT INTO files_fts(rowid, section_title, content, rel_path, root_label) VALUES (?,?,?,?,?)",
                (cur.lastrowid, title, chunk, rel, label),
            )
            inserted += 1
    conn.execute(
        "INSERT OR REPLACE INTO meta(key, value) VALUES ('source_mtime', ?)",
        (str(source_mtime),),
    )
    conn.commit()
    return inserted


def _expand_query(query: str) -> list[str]:
    q = query.strip()
    out = [q] if q else []
    for alias, canonical in QUERY_ALIASES.items():
        if alias in q and canonical not in out:
            out.append(canonical)
    return out[:4]


def _query_terms(query: str) -> list[str]:
    terms: list[str] = []
    for part in re.split(r"[\s/\\._-]+", query.strip()):
        tok = part.strip().lower()
        if len(tok) >= 2 and tok not in terms:
            terms.append(tok)
    if query.strip().lower() not in terms and len(query.strip()) >= 2:
        terms.insert(0, query.strip().lower())
    return terms[:6]


def _path_symbol_boost(rel_path: str, content: str, terms: list[str]) -> float:
    rel = rel_path.lower()
    boost = 0.0
    for term in terms:
        if term in rel:
            boost += 3.0
        if rel.endswith(f"{term}.py") or rel.endswith(f"{term}.md"):
            boost += 2.0
        if f"def {term}" in content or f"class {term}" in content:
            boost += 1.5
        elif term in content.lower():
            boost += 0.3
    return boost


def _rg_fallback(query: str, max_hits: int) -> list[tuple[str, str, str]]:
    """ripgrep 符号兜底：FTS/LIKE 弱命中时补路径+行号。"""
    if not _symbol_fallback_enabled() or len(query.strip()) < 2:
        return []
    if shutil.which("rg") is None:
        return []

    q = query.strip()
    out: list[tuple[str, str, str]] = []
    seen: set[str] = set()
    for root in files_index_roots():
        base: Path = root["path"]
        label: str = root["label"]
        if not base.is_dir():
            continue
        cmd = [
            "rg",
            "-n",
            "--no-heading",
            "--max-count",
            "2",
            "-S",
            q,
            "--glob",
            "!.venv/**",
            "--glob",
            "!.git/**",
            "--glob",
            "!node_modules/**",
            "--glob",
            "!data/retrieval/**",
            "--glob",
            "!data/tam/**",
            str(base),
        ]
        try:
            proc = subprocess.run(
                cmd,
                capture_output=True,
                text=True,
                timeout=12,
                encoding="utf-8",
                errors="replace",
            )
        except (OSError, subprocess.TimeoutExpired):
            continue
        if proc.returncode not in (0, 1):
            continue
        for line in proc.stdout.splitlines():
            if ":" not in line:
                continue
            path_part, rest = line.split(":", 1)
            if ":" in rest:
                line_no, snippet = rest.split(":", 1)
            else:
                line_no, snippet = "?", rest
            try:
                rel = Path(path_part).resolve().relative_to(base.resolve()).as_posix()
            except ValueError:
                continue
            key = f"{label}:{rel}"
            if key in seen:
                continue
            seen.add(key)
            title = f"rg L{line_no}"
            chunk = f"{snippet.strip()[:800]}"
            out.append((label, rel, f"## {label}:{rel} › {title}\n\n{chunk}"))
            if len(out) >= max_hits:
                return out
    return out


from tools.retrieval.fts_util import fts_match_query


def _fts(conn: sqlite3.Connection, query: str, limit: int) -> list[int]:
    if len(query.strip()) < 2:
        return []
    try:
        rows = conn.execute(
            """
            SELECT rowid FROM files_fts
            WHERE files_fts MATCH ?
            ORDER BY bm25(files_fts)
            LIMIT ?
            """,
            (fts_match_query(query), limit),
        ).fetchall()
        return [int(r["rowid"]) for r in rows]
    except sqlite3.OperationalError:
        return []


def search_files_db(
    query: str,
    *,
    max_hits: int = 5,
    max_chars: int = 3000,
) -> tuple[str, bool]:
    q = query.strip()
    if not q:
        return "错误：缺少 query。", False
    if not files_index_enabled():
        return "错误：工作区文件索引未启用（config files.enabled）。", False

    ensure_files_index()
    conn = _connect()
    try:
        rrf: dict[int, float] = defaultdict(float)
        for term in _expand_query(q):
            for rank, rowid in enumerate(_fts(conn, term, 20)):
                rrf[rowid] += 1.0 / (RRF_K + rank + 1)
        if not rrf:
            rows = conn.execute(
                """
                SELECT id FROM chunks
                WHERE content LIKE ? OR rel_path LIKE ?
                LIMIT ?
                """,
                (f"%{q}%", f"%{q}%", max_hits * 2),
            ).fetchall()
            ranked = [(int(r["id"]), 1.0) for r in rows]
        else:
            terms = _query_terms(q)
            boosted: list[tuple[int, float]] = []
            for rowid, score in rrf.items():
                row = conn.execute(
                    "SELECT rel_path, content FROM chunks WHERE id=?",
                    (rowid,),
                ).fetchone()
                if row:
                    score += _path_symbol_boost(row["rel_path"], row["content"], terms)
                boosted.append((rowid, score))
            ranked = sorted(boosted, key=lambda x: x[1], reverse=True)

        if not ranked:
            rg_chunks = _rg_fallback(q, max_hits)
            if rg_chunks:
                lines = [f"# 文件搜索「{q}」· ripgrep 兜底 {len(rg_chunks)} 处", ""]
                total = len(lines[0])
                used = 0
                for _label, _rel, chunk in rg_chunks:
                    if used >= max_hits:
                        break
                    if total + len(chunk) > max_chars and used:
                        break
                    lines.append(chunk)
                    lines.append("")
                    total += len(chunk)
                    used += 1
                lines.append("全文用 read_file(path)，path 格式：`label:相对路径`。")
                return "\n".join(lines), True
            return f"未在已索引文件中找到「{q}」。可换关键词或 list_files 看根目录。", False

        lines = [f"# 文件搜索「{q}」· 前 {min(len(ranked), max_hits)} 处", ""]
        total = len(lines[0])
        used = 0
        seen_refs: set[str] = set()
        for rowid, _score in ranked:
            if used >= max_hits:
                break
            row = conn.execute(
                "SELECT root_label, rel_path, section_title, content FROM chunks WHERE id=?",
                (rowid,),
            ).fetchone()
            if not row:
                continue
            ref = f"{row['root_label']}:{row['rel_path']}"
            if ref in seen_refs:
                continue
            seen_refs.add(ref)
            chunk = (
                f"## {ref} › {row['section_title']}\n\n{row['content'][:1200]}"
            ).strip()
            if total + len(chunk) > max_chars and used:
                break
            lines.append(chunk)
            lines.append("")
            total += len(chunk)
            used += 1
        lines.append("全文用 read_file(path)，path 格式：`label:相对路径`。")
        return "\n".join(lines), True
    finally:
        conn.close()
