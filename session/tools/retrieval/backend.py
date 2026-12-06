"""本地全文检索入口。可选的外部记忆库后端不在公开树里。"""

from __future__ import annotations

from pathlib import Path
from typing import Protocol

import yaml

from tools.memory_sections import read_memory_sections
from tools.memory_tools import read_memory_file
from tools.retrieval.local_fts import search_local

ROOT = Path(__file__).resolve().parent.parent.parent


def _load_backend_name() -> str:
    for name in ("config.yaml", "config.example.yaml"):
        path = ROOT / name
        if not path.is_file():
            continue
        cfg = yaml.safe_load(path.read_text(encoding="utf-8")) or {}
        return str((cfg.get("memory") or {}).get("retrieval_backend", "local"))
    return "local"


class RetrievalBackend(Protocol):
    def search(self, query: str, *, max_sections: int = 3, max_chars: int = 2000) -> tuple[str, bool]: ...

    def read_section(self, target: str, section: str, *, max_sections: int = 2, max_chars: int = 2500) -> tuple[str, str]: ...

    def read_full(self, target: str) -> str: ...


class LocalRetrievalBackend:
    def search(self, query: str, *, max_sections: int = 3, max_chars: int = 2000) -> tuple[str, bool]:
        return search_local(query, max_sections=max_sections, max_chars=max_chars)

    def read_section(
        self,
        target: str,
        section: str,
        *,
        max_sections: int = 2,
        max_chars: int = 2500,
    ) -> tuple[str, str]:
        return read_memory_sections(target, section, max_sections=max_sections, max_chars=max_chars)

    def read_full(self, target: str) -> str:
        return read_memory_file(target)


_backends: dict[str, RetrievalBackend] = {}


def get_backend(name: str | None = None) -> RetrievalBackend:
    key = name or _load_backend_name()
    if key not in _backends:
        if key != "local":
            raise ValueError(f"未知 retrieval_backend: {key}（公开树只提供 local）")
        _backends[key] = LocalRetrievalBackend()
    return _backends[key]
