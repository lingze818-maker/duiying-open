"""compress_dialog（模型驱动的对话压缩）执行器测试。"""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from tools.dialog_compress import apply_model_compression, archive_dialog, message_units

_REPO_ARCHIVE = Path(__file__).resolve().parents[1] / "data" / "logs" / "dialog-archive"


def _archive_snapshot(root: Path) -> dict[str, str]:
    if not root.exists():
        return {}
    out: dict[str, str] = {}
    for path in root.rglob("*"):
        if path.is_file():
            out[str(path.relative_to(root))] = path.read_text(encoding="utf-8")
    return out


@pytest.fixture(autouse=True)
def _默认归档不得写入仓库():
    """漏传 archive_dir 时会落到 data/logs/dialog-archive/，这里直接失败。"""
    before = _archive_snapshot(_REPO_ARCHIVE)
    yield
    after = _archive_snapshot(_REPO_ARCHIVE)
    assert after == before, "测试写入了仓库默认归档目录 data/logs/dialog-archive/"


def make_dialog(rounds: list[tuple[str, str]]) -> list[dict]:
    dialog: list[dict] = []
    for user_text, assistant_text in rounds:
        dialog.append({"role": "user", "content": user_text})
        dialog.append({"role": "assistant", "content": assistant_text})
    return dialog


def test_压缩后_旧轮替换为摘要块_最近两轮原文保留(tmp_path: Path):
    rounds = [(f"问题{i}", f"回答{i}，涉及决策{i}。") for i in range(1, 6)]
    working = make_dialog(rounds)
    ok, stats = apply_model_compression(
        working,
        "用户依次确认了决策1到5；决策3涉及文件路径/data/x。",
        keep_last_rounds=2,
        session_key="t1",
        archive_dir=str(tmp_path / "arch-t1"),
    )
    assert ok is True
    assert stats["archived_messages"] == 6  # 前 3 轮 × 2 条
    assert stats["kept_rounds"] == 2
    assert stats["kept_units"] == 4  # 最近两轮各含 user、assistant 两个单元
    assert stats["dropped_rounds"] == 3

    roles = [m["role"] for m in working]
    assert roles.count("system") >= 1
    body = "\n".join(str(m.get("content", "")) for m in working if m.get("role") != "system")
    assert "回答4" in body and "回答5" in body, "最近两轮原文应保留"
    assert "问题1" not in body, "旧轮原文应已替换为摘要"
    # 模型摘要进 system 块：关键细节（决策与路径）在摘要里，不在正文
    sys_text = "\n".join(str(m.get("content", "")) for m in working if m.get("role") == "system")
    assert "决策3涉及文件路径/data/x" in sys_text, "模型摘要应保留关键细节"


def test_归档是_append_only_jsonl_原文可恢复(tmp_path: Path):
    """生产路径只归档被替换的旧轮，且这些原文能原样恢复。"""
    rounds = [(f"问题{i}", f"回答{i}") for i in range(4)]
    original = make_dialog(rounds)
    working = [dict(m) for m in original]
    archive_dir = tmp_path / "arch"
    ok, stats = apply_model_compression(
        working,
        "前三轮已压缩",
        keep_last_rounds=1,
        session_key="t2",
        archive_dir=str(archive_dir),
    )
    assert ok is True
    dropped = original[:6]  # 前 3 轮；最后一轮留在工作副本
    path = Path(stats["archive_path"])
    lines = path.read_text(encoding="utf-8").strip().split("\n")
    event = json.loads(lines[-1])
    assert event["session"] == "t2"
    assert event["messages"] == dropped
    restored = [(m["role"], m["content"]) for m in event["messages"]]
    assert restored[0] == ("user", "问题0")
    assert restored[-1] == ("assistant", "回答2")
    assert all(m["content"] != "回答3" for m in event["messages"])

    again = [dict(m) for m in original]
    apply_model_compression(
        again,
        "第二次压缩",
        keep_last_rounds=1,
        session_key="t2-again",
        archive_dir=str(archive_dir),
    )
    appended = path.read_text(encoding="utf-8").strip().split("\n")
    assert len(appended) == 2
    assert json.loads(appended[0])["messages"] == dropped


def test_缺少稳定session_key时不压缩也不写归档(tmp_path: Path):
    original = make_dialog([("q1", "a1"), ("q2", "a2"), ("q3", "a3")])
    archive_dir = tmp_path / "arch-session"
    for key in ("", "default", "  "):
        trial = [dict(m) for m in original]
        ok, stats = apply_model_compression(
            trial,
            "有摘要",
            keep_last_rounds=1,
            session_key=key,
            archive_dir=str(archive_dir),
        )
        assert ok is False
        assert stats["reason"] == "需要稳定的 session_key"
        assert trial == original
    omitted = [dict(m) for m in original]
    ok, stats = apply_model_compression(
        omitted, "有摘要", keep_last_rounds=1, archive_dir=str(archive_dir)
    )
    assert ok is False
    assert stats["reason"] == "需要稳定的 session_key"
    assert omitted == original
    assert not archive_dir.exists()
    with pytest.raises(ValueError, match="需要稳定的 session_key"):
        archive_dialog(
            [{"role": "user", "content": "x"}],
            session_key="default",
            archive_dir=str(tmp_path / "direct"),
        )


def test_同一天不同会话共用jsonl并按session字段区分(tmp_path: Path):
    archive_dir = tmp_path / "arch-shared"
    dialog = make_dialog([("q1", "a1"), ("q2", "a2"), ("q3", "a3")])
    first = [dict(m) for m in dialog]
    second = [dict(m) for m in dialog]
    ok_a, stats_a = apply_model_compression(
        first,
        "摘要A",
        keep_last_rounds=1,
        session_key="im:qq:111",
        archive_dir=str(archive_dir),
    )
    ok_b, stats_b = apply_model_compression(
        second,
        "摘要B",
        keep_last_rounds=1,
        session_key="web-abc",
        archive_dir=str(archive_dir),
    )
    assert ok_a is True and ok_b is True
    assert Path(stats_a["archive_path"]) == Path(stats_b["archive_path"])
    lines = Path(stats_a["archive_path"]).read_text(encoding="utf-8").strip().split("\n")
    assert len(lines) == 2
    assert {json.loads(line)["session"] for line in lines} == {"im:qq:111", "web-abc"}


def test_摘要为空或轮数不足时不压缩():
    rounds = [("q", "a"), ("q2", "a2")]
    working = make_dialog(rounds)
    ok, stats = apply_model_compression(working, "", keep_last_rounds=2)
    assert ok is False
    ok, stats = apply_model_compression(working, "摘要", keep_last_rounds=5)
    assert ok is False


def test_system消息保留在头部且摘要追加到其内容尾部(tmp_path: Path):
    working = [
        {"role": "system", "content": "你是企业会话助手。"},
        {"role": "user", "content": "q1"},
        {"role": "assistant", "content": "a1"},
        {"role": "user", "content": "q2"},
        {"role": "assistant", "content": "a2"},
        {"role": "user", "content": "q3"},
        {"role": "assistant", "content": "a3"},
    ]
    archive_dir = tmp_path / "arch-sys"
    ok, stats = apply_model_compression(
        working,
        "压缩摘要内容",
        keep_last_rounds=1,
        session_key="t3",
        archive_dir=str(archive_dir),
    )
    assert Path(stats["archive_path"]).parent == archive_dir
    assert ok is True
    systems = [m for m in working if m.get("role") == "system"]
    assert len(systems) == 1
    assert "你是企业会话助手。" in systems[0]["content"]
    assert "压缩摘要内容" in systems[0]["content"]


def _load_last_event(path: str) -> dict:
    lines = Path(path).read_text(encoding="utf-8").strip().split("\n")
    return json.loads(lines[-1])


def test_中段system在保留轮里留在原位且不并进头部(tmp_path: Path):
    working = [
        {"role": "system", "content": "头部人设"},
        {"role": "user", "content": "q1"},
        {"role": "assistant", "content": "a1"},
        {"role": "system", "content": "中段提醒：路径/tmp/keep-me"},
        {"role": "user", "content": "q2"},
        {"role": "assistant", "content": "a2"},
        {"role": "user", "content": "q3"},
        {"role": "assistant", "content": "a3"},
    ]
    ok, _stats = apply_model_compression(
        working,
        "只压缩第一轮",
        keep_last_rounds=2,
        session_key="mid-keep",
        archive_dir=str(tmp_path / "arch-mid-keep"),
    )
    assert ok is True
    assert working[0]["role"] == "system"
    assert "头部人设" in working[0]["content"]
    assert "中段提醒：路径/tmp/keep-me" not in working[0]["content"]
    idx = next(i for i, m in enumerate(working) if m.get("content") == "中段提醒：路径/tmp/keep-me")
    assert working[idx]["role"] == "system"
    assert working[idx + 1]["content"] == "q2"


def test_中段system落在旧轮时进入归档且统计按实际单元计数(tmp_path: Path):
    working = [
        {"role": "system", "content": "头部人设"},
        {"role": "user", "content": "q1"},
        {"role": "assistant", "content": "a1"},
        {"role": "system", "content": "中段提醒：路径/tmp/old"},
        {"role": "user", "content": "q2"},
        {"role": "assistant", "content": "a2"},
        {"role": "user", "content": "查一下"},
        {
            "role": "assistant",
            "content": "",
            "tool_calls": [{"id": "c1", "function": {"name": "search_log", "arguments": "{}"}}],
        },
        {"role": "tool", "tool_call_id": "c1", "content": "查询结果"},
        {"role": "assistant", "content": "查完了"},
    ]
    ok, stats = apply_model_compression(
        working,
        "旧轮摘要",
        keep_last_rounds=1,
        session_key="mid-arch",
        archive_dir=str(tmp_path / "arch-mid-old"),
    )
    assert ok is True
    event = _load_last_event(stats["archive_path"])
    archived = [(m.get("role"), m.get("content")) for m in event["messages"]]
    assert ("system", "中段提醒：路径/tmp/old") in archived
    assert ("user", "q1") in archived and ("assistant", "a2") in archived
    assert all(m.get("content") != "查完了" for m in event["messages"])
    assert stats["kept_rounds"] == 1
    assert stats["kept_units"] == 3  # user + (assistant, tool) + assistant
    assert stats["dropped_rounds"] == 2
    kept_text = [m.get("content") for m in working]
    assert "查一下" in kept_text and "查完了" in kept_text
    assert "中段提醒：路径/tmp/old" not in kept_text


def test_tool_calls与tool响应作为原子单元不被拆散():
    dialog = [
        {"role": "user", "content": "查一下"},
        {
            "role": "assistant",
            "content": "",
            "tool_calls": [{"id": "c1", "function": {"name": "search_log", "arguments": "{}"}}],
        },
        {"role": "tool", "tool_call_id": "c1", "content": "查询结果"},
        {"role": "user", "content": "下一个问题"},
        {"role": "assistant", "content": "回答"},
    ]
    units = message_units(dialog)
    assert len(units) == 4  # user / assistant+tool单元 / user / assistant
    assert len(units[1]) == 2


def test_多轮压缩后归档JSON序列化不炸(tmp_path: Path):
    from tools.dialog_compress import archive_dialog
    dialog = [{"role": "user", "content": "内容"}, {"role": "assistant", "content": "回复"}]
    archive_dialog(dialog, session_key="s", archive_dir=str(tmp_path / "arch-json"))
