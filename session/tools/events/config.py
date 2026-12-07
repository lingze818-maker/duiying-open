"""events 配置（config.yaml → events）。"""

from __future__ import annotations

from pathlib import Path
from typing import Any

import yaml

ROOT = Path(__file__).resolve().parent.parent.parent

EVENT_TYPES = (
    "state_change",
    "decision",
    "preference",
    "action",
    "relationship",
    "dialogue",
    "system",
)

EVENT_TYPE_LABEL = {
    "state_change": "状态变化",
    "decision": "决策",
    "preference": "偏好",
    "action": "行动",
    "relationship": "关系",
    "dialogue": "对话",
    "system": "系统",
}

# 外部 prompt 可能输出 system_event，入库统一为 system
EVENT_TYPE_ALIASES = {"system_event": "system"}


def normalize_event_type(raw: str) -> str:
    t = str(raw or "").strip()
    t = EVENT_TYPE_ALIASES.get(t, t)
    return t if t in EVENT_TYPE_LABEL else "dialogue"


def _cfg() -> dict[str, Any]:
    path = ROOT / "config.yaml"
    if not path.is_file():
        return {}
    data = yaml.safe_load(path.read_text(encoding="utf-8")) or {}
    return data.get("events", {}) or {}


def events_enabled() -> bool:
    return bool(_cfg().get("enabled", False))


def extract_enabled() -> bool:
    ex = _cfg().get("extract", {}) or {}
    return events_enabled() and bool(ex.get("enabled", True))


def db_path() -> Path:
    rel = str(_cfg().get("db", "data/events/events_v1.sqlite"))
    p = Path(rel.replace("\\", "/"))
    return p if p.is_absolute() else ROOT / p


def extract_cfg() -> dict[str, Any]:
    ex = dict(_cfg().get("extract", {}) or {})
    ex.setdefault("base_url", "http://127.0.0.1:11434")
    ex.setdefault("model", "qwen3.5:0.8b")
    ex.setdefault("temperature", 0.1)
    ex.setdefault("min_turn_chars", 40)
    ex.setdefault("debounce_seconds", 3)
    ex.setdefault("timeout", 120.0)
    ex.setdefault("num_predict", 2048)
    ex.setdefault("think", False)
    ex.setdefault("use_chat_api", True)
    return ex


def search_limits() -> tuple[int, int]:
    cfg = _cfg()
    return int(cfg.get("search_max_hits", 5)), int(cfg.get("search_max_chars", 2000))
