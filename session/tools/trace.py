from __future__ import annotations

from dataclasses import asdict, dataclass, field
from typing import Any


@dataclass
class ToolTrace:
    name: str
    arguments: dict[str, Any] = field(default_factory=dict)
    ok: bool = True
    summary: str = ""
    chars: int = 0

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


def traces_to_meta(
    traces: list[ToolTrace],
    *,
    attempted: bool = False,
    injected: bool = False,
    miss: bool = False,
    weak_hit: bool = False,
    compression: dict[str, Any] | None = None,
    context_usage: dict[str, Any] | None = None,
    intercept: dict[str, Any] | None = None,
    dialog_compression: dict[str, Any] | None = None,
) -> dict[str, Any]:
    hits = sum(1 for t in traces if t.ok)
    meta: dict[str, Any] = {
        "tools": [t.to_dict() for t in traces],
        "retrieval": {
            "attempted": attempted,
            "injected": injected,
            "miss": miss,
            "weak_hit": weak_hit,
            "hits": hits,
            "total": len(traces),
        },
    }
    if compression:
        meta["compression"] = compression
    if context_usage:
        meta["context"] = context_usage
    if intercept:
        meta["intercept"] = intercept
    if dialog_compression:
        meta["dialog_compression"] = dialog_compression
    return {"duiying_meta": meta}


def meta_with_sidecar(
    base_meta: dict[str, Any],
    *,
    verdict: dict[str, Any],
) -> dict[str, Any]:
    """在 duiying_meta 上附加 sidecar 字段（供 UI 第二轮替换）。"""
    out = dict(base_meta)
    dm = dict(out.get("duiying_meta") or {})
    dm["sidecar"] = verdict
    out["duiying_meta"] = dm
    return out
