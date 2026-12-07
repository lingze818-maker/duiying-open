"""逐字 log 检索 backend（独立索引，不进入 prefetch）。"""

from __future__ import annotations

from pathlib import Path

import yaml

from tools.retrieval.log_fts import search_log
from tools.retrieval.log_read import read_log_file

ROOT = Path(__file__).resolve().parent.parent.parent


def _verbatim_limits() -> tuple[int, int, int]:
    cfg_path = ROOT / "config.yaml"
    cfg = yaml.safe_load(cfg_path.read_text(encoding="utf-8")) if cfg_path.is_file() else {}
    v = (cfg or {}).get("verbatim", {}) or {}
    return (
        int(v.get("max_snippets", 3)),
        int(v.get("max_chars", 1500)),
        int(v.get("snippet_max_chars", 500)),
    )


class LogRetrievalBackend:
    def search(self, query: str) -> tuple[str, bool]:
        max_snippets, max_chars, snippet_max = _verbatim_limits()
        return search_log(
            query,
            max_snippets=max_snippets,
            max_chars=max_chars,
            snippet_max_chars=snippet_max,
        )

    def read(
        self,
        *,
        date: str | None = None,
        file: str | None = None,
        source: str = "auto",
        offset: int = 0,
        max_chars: int | None = None,
    ) -> tuple[str, bool]:
        return read_log_file(
            date=date,
            file=file,
            source=source,
            offset=offset,
            max_chars=max_chars,
        )


_log_backend: LogRetrievalBackend | None = None


def get_log_backend() -> LogRetrievalBackend:
    global _log_backend
    if _log_backend is None:
        _log_backend = LogRetrievalBackend()
    return _log_backend
