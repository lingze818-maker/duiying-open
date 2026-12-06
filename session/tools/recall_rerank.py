"""召回精排（阶段 5）：可选 bge-reranker / lexical 兜底。

- 默认关闭（config memory.reranker.enabled=false）
- 仅在**单通道内**对已有候选重排，不混搜 tam/log/events
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path
from typing import Any

import yaml

ROOT = Path(__file__).resolve().parent.parent

_TOKEN_RE = re.compile(r"[\u4e00-\u9fff]{2,}|[A-Za-z0-9]{2,}")


@dataclass
class RerankCandidate:
    text: str
    score: float = 0.0
    meta: dict[str, Any] | None = None


def _load_cfg() -> dict[str, Any]:
    path = ROOT / "config.yaml"
    if not path.is_file():
        return {}
    data = yaml.safe_load(path.read_text(encoding="utf-8")) or {}
    cfg = (data.get("memory") or {}).get("reranker") or {}
    cfg.setdefault("enabled", False)
    cfg.setdefault("backend", "lexical")  # lexical | bge
    cfg.setdefault("model", "BAAI/bge-reranker-v2-m3")
    cfg.setdefault("top_k", 5)
    cfg.setdefault("min_score", 0.05)
    cfg.setdefault("skill_prefetch", True)
    cfg.setdefault("log_prefetch", False)
    cfg.setdefault("recall_cards", False)
    return cfg


def reranker_enabled(cfg: dict[str, Any] | None = None) -> bool:
    cfg = cfg or _load_cfg()
    return bool(cfg.get("enabled", False))


def reranker_stats(cfg: dict[str, Any] | None = None) -> dict[str, Any]:
    cfg = cfg or _load_cfg()
    backend = str(cfg.get("backend", "lexical"))
    model = str(cfg.get("model", "BAAI/bge-reranker-v2-m3"))
    bge_available = _get_bge_reranker(model) is not None if backend == "bge" else False
    return {
        "enabled": reranker_enabled(cfg),
        "backend": backend,
        "model": cfg.get("model"),
        "top_k": int(cfg.get("top_k", 5)),
        "bge_available": bge_available,
        "skill_prefetch": bool(cfg.get("skill_prefetch", True)),
    }


def _tokenize(text: str) -> set[str]:
    return {t.lower() for t in _TOKEN_RE.findall(text or "")}


def lexical_score(query: str, passage: str) -> float:
    """词面重合 + 子串加权（无模型依赖）。"""
    q_tokens = _tokenize(query)
    if not q_tokens:
        return 0.0
    passage_l = (passage or "").lower()
    p_tokens = _tokenize(passage)
    overlap = q_tokens & p_tokens
    base = len(overlap) / max(len(q_tokens), 1)
    substring_bonus = sum(0.12 for t in q_tokens if t in passage_l)
    length_penalty = 0.0
    if len(passage) > 4000:
        length_penalty = 0.05
    return base + substring_bonus - length_penalty


@lru_cache(maxsize=1)
def _get_bge_reranker(model_name: str):
    try:
        from FlagEmbedding import FlagReranker
    except ImportError:
        return None
    try:
        return FlagReranker(model_name, use_fp16=True)
    except Exception:
        return None


def _bge_scores(query: str, passages: list[str], model_name: str) -> list[float] | None:
    reranker = _get_bge_reranker(model_name)
    if reranker is None:
        return None
    pairs = [[query, p] for p in passages]
    try:
        scores = reranker.compute_score(pairs, normalize=True)
        if isinstance(scores, (int, float)):
            return [float(scores)]
        return [float(s) for s in scores]
    except Exception:
        return None


def rerank_passages(
    query: str,
    passages: list[str],
    *,
    channel: str = "skill",
    cfg: dict[str, Any] | None = None,
    force: bool = False,
) -> list[RerankCandidate]:
    """对单通道候选精排；返回按 score 降序。"""
    cfg = cfg or _load_cfg()
    if not passages:
        return []

    if not force and not reranker_enabled(cfg):
        return [RerankCandidate(text=p, score=0.0, meta={"channel": channel}) for p in passages]

    channel_key = f"{channel}_prefetch" if channel in ("skill", "log") else channel
    if not force and channel in ("skill", "log") and not cfg.get(channel_key, channel == "skill"):
        return [RerankCandidate(text=p, score=0.0, meta={"channel": channel}) for p in passages]
    if not force and channel == "recall_cards" and not cfg.get("recall_cards", False):
        return [RerankCandidate(text=p, score=0.0, meta={"channel": channel}) for p in passages]

    backend = str(cfg.get("backend", "lexical"))
    model = str(cfg.get("model", "BAAI/bge-reranker-v2-m3"))
    min_score = float(cfg.get("min_score", 0.05))
    top_k = int(cfg.get("top_k", 5))

    scores: list[float] | None = None
    used_backend = backend
    if backend == "bge":
        scores = _bge_scores(query, passages, model)
        if scores is None:
            used_backend = "lexical"

    if scores is None:
        scores = [lexical_score(query, p) for p in passages]

    ranked = sorted(
        (
            RerankCandidate(
                text=p,
                score=float(s),
                meta={"channel": channel, "backend": used_backend},
            )
            for p, s in zip(passages, scores)
        ),
        key=lambda c: c.score,
        reverse=True,
    )
    filtered = [c for c in ranked if c.score >= min_score] or ranked[:1]
    return filtered[:top_k]


def apply_rerank_to_blocks(
    query: str,
    blocks: list[str],
    *,
    channel: str = "skill",
    max_items: int | None = None,
) -> list[str]:
    """prefetch 用：重排后只返回 text 列表。"""
    if len(blocks) <= 1:
        return blocks
    cfg = _load_cfg()
    if not reranker_enabled(cfg):
        return blocks
    ranked = rerank_passages(query, blocks, channel=channel, cfg=cfg)
    out = [c.text for c in ranked]
    if max_items is not None:
        out = out[:max_items]
    return out


def rerank_dict_items(
    query: str,
    items: list[dict[str, Any]],
    *,
    text_key: str = "front",
    channel: str = "recall_cards",
) -> list[dict[str, Any]]:
    if len(items) <= 1:
        return items
    texts = [str(it.get(text_key) or "") for it in items]
    ranked = rerank_passages(query, texts, channel=channel)
    order = {c.text: i for i, c in enumerate(ranked)}
    default = len(ranked)
    return sorted(items, key=lambda it: order.get(str(it.get(text_key) or ""), default))
