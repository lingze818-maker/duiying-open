"""compress_dialog 要能从 dev 轨的 tool_calls 走到执行器，near_limit 时才提醒。"""

from __future__ import annotations

import asyncio
import json
from pathlib import Path

import pytest

from tools.dialog_compress import (
    NEAR_LIMIT_NUDGE,
    compress_dialog_tool_spec,
    near_limit_nudge_text,
    with_compress_dialog_tool,
)


def test_dev轨才把compress_dialog放进工具清单():
    base = [{"type": "function", "function": {"name": "get_current_time", "parameters": {}}}]
    dev = with_compress_dialog_tool(base, chat_mode="dev")
    companion = with_compress_dialog_tool(
        [*base, compress_dialog_tool_spec()], chat_mode="companion"
    )
    dev_names = [t["function"]["name"] for t in dev]
    companion_names = [t["function"]["name"] for t in companion]
    assert "compress_dialog" in dev_names
    assert "compress_dialog" not in companion_names
    assert "get_current_time" in dev_names


def test_near_limit提醒只在dev轨且接近上限时出现():
    usage = {"near_limit": True, "est_tokens": 10}
    assert "compress_dialog" in near_limit_nudge_text(chat_mode="dev", usage_meta=usage)
    assert near_limit_nudge_text(chat_mode="dev", usage_meta=usage) == NEAR_LIMIT_NUDGE
    assert near_limit_nudge_text(chat_mode="companion", usage_meta=usage) == ""
    assert near_limit_nudge_text(chat_mode="development", usage_meta={"near_limit": False}) == ""
    assert near_limit_nudge_text(chat_mode="dev", usage_meta=None) == ""


def _history() -> list[dict]:
    dialog: list[dict] = [{"role": "system", "content": "你是对影。"}]
    for i in range(1, 5):
        dialog.append({"role": "user", "content": f"问题{i}"})
        dialog.append({"role": "assistant", "content": f"回答{i}"})
    return dialog


def test_模型tool_call能压缩工作副本且near_limit提醒进系统消息(tmp_path: Path, monkeypatch):
    from tools.agent_loop import stream_agent_loop

    archive = tmp_path / "arch"
    monkeypatch.setattr(
        "tools.dialog_compress.resolve_archive_dir", lambda: str(archive)
    )
    monkeypatch.setattr(
        "server.tool_definitions",
        lambda **_kwargs: [
            {"type": "function", "function": {"name": "get_current_time", "parameters": {}}}
        ],
    )
    monkeypatch.setattr(
        "tools.server_tool_run.server_factual_tool_traces",
        lambda *_a, **_k: ([], None),
    )

    async def no_action(*_a, **_k):
        return [], None

    monkeypatch.setattr(
        "tools.server_action_tool_run.server_action_tool_traces", no_action
    )
    monkeypatch.setattr(
        "tools.memory_prefetch.ensure_log_search",
        lambda *_a, **_k: (None, []),
    )

    seen: list[dict] = []
    state = {"n": 0}

    async def fake_complete(working, tools=None, tool_choice=None, llm_cfg=None):
        seen.append(
            {
                "tools": [t["function"]["name"] for t in (tools or [])],
                "system": working[0]["content"],
            }
        )
        state["n"] += 1
        if state["n"] == 1:
            return {
                "choices": [
                    {
                        "message": {
                            "role": "assistant",
                            "content": "",
                            "tool_calls": [
                                {
                                    "id": "call-compress",
                                    "function": {
                                        "name": "compress_dialog",
                                        "arguments": json.dumps(
                                            {
                                                "summary": "决策1已确认，路径/data/x。",
                                                "keep_last_rounds": 2,
                                            },
                                            ensure_ascii=False,
                                        ),
                                    },
                                }
                            ],
                        }
                    }
                ]
            }
        return {"choices": [{"message": {"role": "assistant", "content": "好"}}]}

    async def fake_stream(*_a, **_k):
        yield 'data: {"choices":[{"delta":{"content":"好"}}]}\n\n'
        yield "data: [DONE]\n\n"

    monkeypatch.setattr("server.complete_deepseek", fake_complete)
    monkeypatch.setattr("server.stream_deepseek", fake_stream)

    working = _history()
    run_state: dict = {}

    async def run():
        async for _chunk in stream_agent_loop(
            working,
            prefetch_traces=[],
            retrieval_status={"attempted": False, "injected": False, "miss": False},
            compress_meta={},
            usage_meta={"near_limit": True},
            user_text="好",
            dialog=[{"role": "user", "content": "好"}],
            stream_temperature=None,
            run_state=run_state,
            chat_mode="dev",
            session_key="web-stable",
        ):
            pass

    asyncio.run(run())

    assert seen, "模型没有被调用"
    assert "compress_dialog" in seen[0]["tools"]
    assert "上下文将满" in seen[0]["system"]
    compressed = run_state["working"]
    assert "决策1已确认，路径/data/x。" in compressed[0]["content"]
    body = "\n".join(
        str(m.get("content") or "") for m in compressed if m.get("role") != "system"
    )
    assert "问题1" not in body
    assert "回答4" in body
    assert compressed[-1]["role"] == "tool"
    assert compressed[-1]["tool_call_id"] == "call-compress"
    assert compressed[-1]["content"].startswith("已压缩")
    assert compressed[-2].get("tool_calls")
    assert compressed[-2]["tool_calls"][0]["id"] == "call-compress"
    archived = list(archive.glob("*.jsonl"))
    assert archived, "生产调用没有写入归档"
    event = json.loads(archived[0].read_text(encoding="utf-8").strip().split("\n")[-1])
    assert event["session"] == "web-stable"
    assert event["messages"][0]["content"] == "问题1"
    assert all(m.get("content") != "回答4" for m in event["messages"])


def test_陪伴轨near_limit不注入提醒也不提供压缩工具(monkeypatch):
    from tools.agent_loop import stream_agent_loop

    monkeypatch.setattr(
        "server.tool_definitions",
        lambda **_kwargs: [
            {
                "type": "function",
                "function": {"name": "compress_dialog", "parameters": {}},
            }
        ],
    )
    monkeypatch.setattr(
        "tools.server_tool_run.server_factual_tool_traces",
        lambda *_a, **_k: ([], None),
    )

    async def no_action(*_a, **_k):
        return [], None

    monkeypatch.setattr(
        "tools.server_action_tool_run.server_action_tool_traces", no_action
    )
    monkeypatch.setattr(
        "tools.memory_prefetch.ensure_log_search",
        lambda *_a, **_k: (None, []),
    )

    seen: list[dict] = []

    async def fake_complete(working, tools=None, tool_choice=None, llm_cfg=None):
        seen.append(
            {
                "tools": [t["function"]["name"] for t in (tools or [])],
                "system": working[0]["content"],
            }
        )
        return {"choices": [{"message": {"role": "assistant", "content": "在"}}]}

    async def fake_stream(*_a, **_k):
        yield "data: [DONE]\n\n"

    monkeypatch.setattr("server.complete_deepseek", fake_complete)
    monkeypatch.setattr("server.stream_deepseek", fake_stream)

    working = [{"role": "system", "content": "你是对影。"}, {"role": "user", "content": "在吗"}]

    async def run():
        async for _chunk in stream_agent_loop(
            working,
            prefetch_traces=[],
            retrieval_status={"attempted": False, "injected": False, "miss": False},
            compress_meta={},
            usage_meta={"near_limit": True},
            user_text="在吗",
            dialog=[{"role": "user", "content": "在吗"}],
            stream_temperature=None,
            chat_mode="companion",
            session_key="web-stable",
        ):
            pass

    asyncio.run(run())
    assert seen
    assert "compress_dialog" not in seen[0]["tools"]
    assert "上下文将满" not in seen[0]["system"]


def test_聊天请求把稳定session_key传进对话轮(monkeypatch):
    """即时通讯渠道不在这批公开会话层里。网页请求仍要把 session_key 和轨道传进循环。"""
    from server import ChatRequest, chat

    loop_seen: dict[str, str] = {}

    async def fake_loop(*_args, **kwargs):
        loop_seen["session_key"] = kwargs.get("session_key") or ""
        loop_seen["chat_mode"] = kwargs.get("chat_mode") or ""
        yield "data: [DONE]\n\n"

    monkeypatch.setattr("server.stream_agent_loop", fake_loop)
    monkeypatch.setattr(
        "server.inject_memory",
        lambda messages, **_kwargs: (
            messages,
            [],
            {
                "attempted": False,
                "injected": False,
                "miss": False,
                "weak_hit": False,
                "context": "",
            },
        ),
    )

    async def run_chat():
        response = await chat(
            ChatRequest(
                messages=[{"role": "user", "content": "在吗"}],
                mode="dev",
                session_key="web-from-client",
                skip_memory=True,
            )
        )
        async for _chunk in response.body_iterator:
            pass

    asyncio.run(run_chat())
    assert loop_seen["session_key"] == "web-from-client"
    assert loop_seen["chat_mode"] == "dev"
