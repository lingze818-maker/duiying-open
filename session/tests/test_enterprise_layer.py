"""补进公开树的企业模块：用虚构笔记，不读私人档案。"""

from __future__ import annotations

from pathlib import Path

import pytest

from agents.dispatcher import dispatch_task
from safety.credentials import load_api_key, save_api_key
from safety.sandbox import assert_agent_access
from tools.action_router import is_tool_action_turn
from tools.dev_tools import dev_tools_enabled
from tools.events.store import ensure_events_db, insert_events, search_events_db
from tools.im.qq_channel import start_qq_private_bot
from tools.im.session_store import append_turn, load_messages, session_key
from tools.mcp_presets import install_mcp_preset
from tools.recall_cross import merge_channel_blocks
from tools.retrieval.local_fts import search_local


def test_本地全文能命中虚构笔记(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    note = tmp_path / "部署说明.md"
    note.write_text("# 部署\n\n## 回滚\n\n先做快照再回滚。\n", encoding="utf-8")
    monkeypatch.setattr("tools.retrieval.local_fts._search_roots", lambda: [tmp_path])
    monkeypatch.setattr("tools.retrieval.local_fts.INDEX_PATH", tmp_path / "index.sqlite")
    monkeypatch.setattr("tools.retrieval.local_fts.INDEX_DIR", tmp_path)
    text, ok = search_local("回滚")
    assert ok
    assert "快照" in text


def test_事件可写入并检索(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    db = tmp_path / "events.sqlite"
    monkeypatch.setattr("tools.events.store.db_path", lambda: db)
    monkeypatch.setattr("tools.events.store.events_enabled", lambda: True)
    info = ensure_events_db()
    assert info["enabled"] is True
    assert insert_events([{"type": "decision", "summary": "采用本地全文", "body": "会话索引用 sqlite"}]) == 1
    assert insert_events([{"type": "decision", "summary": "采用本地全文", "body": "会话索引用 sqlite"}]) == 0
    hits = search_events_db("全文")
    assert hits and hits[0]["summary"] == "采用本地全文"


def test_即时通讯默认不启动且会话可分开存放(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr("tools.im.session_store.SESSION_DIR", tmp_path)
    start_qq_private_bot({"enabled": False}, {})
    with pytest.raises(RuntimeError):
        start_qq_private_bot({"enabled": True}, {})
    key = session_key("demo", "peer-1")
    append_turn(key, channel="demo", peer_id="peer-1", user_text="你好", assistant_text="在", max_messages=20)
    assert load_messages(key)[0]["content"] == "你好"


def test_开发工具与命令默认关闭():
    assert dev_tools_enabled() is False
    assert is_tool_action_turn("继续") is False


def test_代理隔离与密钥不落盘():
    with pytest.raises(PermissionError):
        assert_agent_access("a", "b")
    with pytest.raises(RuntimeError):
        save_api_key("not-a-real-key")
    assert load_api_key(env_name="DUIYING_TEST_ABSENT_KEY") == ""


def test_mcp预设未确认不写入(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    import asyncio

    monkeypatch.setattr("tools.mcp_install.INSTALL_PATH", tmp_path / "installed.json")
    text, ok = asyncio.run(install_mcp_preset("duiying-memory", confirm=False))
    assert ok is False
    assert text
    assert not (tmp_path / "installed.json").exists()
    text, ok = asyncio.run(install_mcp_preset("duiying-memory", confirm=True))
    assert ok is True
    assert "duiying-memory" in text


def test_多通道文本可以合并():
    merged = merge_channel_blocks("甲", None, "乙")
    assert "甲" in merged and "乙" in merged


def test_代理可以分发任务(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr("safety.sandbox.AGENTS_ROOT", tmp_path)
    monkeypatch.setattr("agents.agent.agent_dir", lambda agent_id: tmp_path / agent_id)
    result = dispatch_task("整理会议纪要", from_agent="lead", to_agent="writer")
    assert result["ok"] is True
    assert result["to"] == "writer"
