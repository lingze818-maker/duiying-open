"""可配置的记忆层加载。默认没有任何层。"""

from __future__ import annotations

from pathlib import Path
from typing import Any

import yaml

ROOT = Path(__file__).resolve().parent.parent


def _cfg(memory_cfg: dict[str, Any] | None = None) -> dict[str, Any]:
    if memory_cfg is not None:
        return memory_cfg
    for name in ("config.yaml", "config.example.yaml"):
        path = ROOT / name
        if path.is_file():
            data = yaml.safe_load(path.read_text(encoding="utf-8")) or {}
            block = data.get("memory") or {}
            return block if isinstance(block, dict) else {}
    return {}


def load_passive_blocks(layers: list[str] | None = None) -> list[tuple[str, str]]:
    cfg = _cfg()
    selected = layers if layers is not None else list(cfg.get("layers") or [])
    blocks: list[tuple[str, str]] = []
    for name in selected:
        path = ROOT / "data" / "memory" / f"{name}.md"
        if path.is_file():
            blocks.append((name, path.read_text(encoding="utf-8").strip()))
    return blocks


def anti_forgetting_blocks(memory_cfg: dict[str, Any] | None = None) -> list[tuple[str, str]]:
    cfg = _cfg(memory_cfg)
    if not cfg.get("keep_layers_on_compress", False):
        return []
    return load_passive_blocks(list(cfg.get("layers") or []))
