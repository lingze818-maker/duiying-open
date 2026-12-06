"""检索接到本仓库根目录的 engine/surface.mjs，不复制第二份引擎。"""

from __future__ import annotations

from pathlib import Path

from tools.open_surface import ENGINE_SURFACE, prefetch_open_surface, resolve_surface_script

REPO = Path(__file__).resolve().parents[2]
CORPUS = REPO / "examples" / "partner-xiaolin"


def test_默认脚本指向仓库根目录的引擎():
    script = resolve_surface_script({"script": ""})
    assert script == ENGINE_SURFACE
    assert script == REPO / "engine" / "surface.mjs"
    assert script.is_file()


def test_示例语料能通过引擎返回路标():
    block, traces = prefetch_open_surface(
        "部署 回滚",
        cfg={
            "enabled": True,
            "script": "",
            "node": "node",
            "roots": [str(CORPUS)],
            "timeout_seconds": 20,
            "limit": 5,
            "json": True,
            "detail": False,
            "links": True,
            "exclude": [],
            "gate": False,
            "rerank": False,
            "extra_args": [],
            "max_chars": 1800,
        },
    )
    assert traces and traces[0].ok
    assert block and "会议纪要" in block
    assert "部署" in traces[0].summary


def test_问候不触发检索():
    block, traces = prefetch_open_surface(
        "你好",
        cfg={
            "enabled": True,
            "script": "",
            "node": "node",
            "roots": [str(CORPUS)],
            "timeout_seconds": 8,
            "limit": 3,
            "json": True,
            "gate": True,
            "links": True,
            "exclude": [],
            "rerank": False,
            "extra_args": [],
            "max_chars": 400,
        },
    )
    assert block is None
    assert traces == []
