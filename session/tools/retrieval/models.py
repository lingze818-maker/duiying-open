from __future__ import annotations

from dataclasses import dataclass, field


@dataclass
class SearchHit:
    rel_path: str
    section_title: str
    content: str
    score: float
    source: str = "hybrid"  # fts | section | hybrid


@dataclass
class SearchResult:
    text: str
    ok: bool
    hits: list[SearchHit] = field(default_factory=list)
