"""状态感知压缩的验收用例（规格：docs/specs/state-aware-compaction.md，见 PR #63）。

用例名开头的编号对应规格「验收清单」的条目序号。全程纯本地：模型用假函数替身，
归档一律写进 tmp_path，并断言没有落到仓库默认归档目录。
"""

from __future__ import annotations

import ast
import asyncio
import copy
import inspect
import json
import os
import re
import subprocess
import sys
from collections import Counter
from pathlib import Path
from typing import Any

import pytest

import tools.dialog_compress
from tools.compaction_quality import (
    RECALL_THRESHOLD,
    extract_recall_terms,
    number_path_recall,
    passes_recall,
    source_text,
)
from tools.context_compress import compress_context, context_usage, estimate_tokens
from tools.dialog_compress import (
    DIGEST_END,
    DIGEST_START,
    DONE_TITLE,
    MODEL_DIGEST_LEDE,
    MODEL_DIGEST_TITLE,
    NEAR_LIMIT_NUDGE,
    TASK_STATE_TITLE,
    apply_model_compression,
    attach_carried_digest,
    compress_dialog_outcome,
    compress_dialog_tool_spec,
    locate_archive_event,
    message_units,
    render_digest_block,
    verify_carried_digest,
    near_limit_nudge_text,
    split_digest_block,
    with_compress_dialog_tool,
)

_REPO_ROOT = Path(__file__).resolve().parents[1]
_REPO_ARCHIVE = _REPO_ROOT / "data" / "logs" / "dialog-archive"
_SAMPLES_DIR = Path(__file__).with_name("fixtures") / "compaction_samples"


def _server() -> Any:
    import server

    return server

# 预算不被 5 整除：131072 × 0.80 = 104857.6 → 104857；131072 × 0.90 = 117964.8 → 117964
BUDGET = 131_072
NUDGE_LIMIT = 104_857
BUDGET_LIMIT = 117_964
CFG: dict[str, Any] = {
    "max_tokens": BUDGET,
    "compress_threshold": 0.90,
    "nudge_threshold": 0.80,
    "keep_recent": 2,
    "chars_per_token": 2,
    "digest_max_chars_per_turn": 400,
    "digest_max_total_chars": 8000,
}
_RETRIEVAL_IDLE = {"attempted": False, "injected": False, "miss": False, "weak_hit": False}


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


def _msg(role: str, n: int, ch: str = "字") -> dict[str, Any]:
    return {"role": role, "content": ch * n}


def _dialog(rounds: list[tuple[int, int]], ch: str = "字") -> list[dict[str, Any]]:
    """每轮 (user 字符数, assistant 字符数)。"""
    out: list[dict[str, Any]] = []
    for user_n, assistant_n in rounds:
        out.append(_msg("user", user_n, ch))
        out.append(_msg("assistant", assistant_n, ch))
    return out


def _exact_est(est: int, parts: int = 6) -> list[dict[str, Any]]:
    """估算 token 恰为 est 的消息列表（chars_per_token=2 时总字符数 = est × 2）。"""
    total = est * 2
    base, extra = divmod(total, parts)
    sizes = [base + (1 if i < extra else 0) for i in range(parts)]
    roles = ["user", "assistant"] * (parts // 2)
    return [_msg(role, n) for role, n in zip(roles, sizes)]


def _run_fallback(messages: list[dict[str, Any]]) -> tuple[Any, dict[str, Any]]:
    out, info = compress_context(messages, CFG)
    return info, context_usage(out, CFG, compression=info)


def _canonical(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False)


async def _drain(response: Any) -> list[str]:
    parts: list[str] = []
    async for chunk in response.body_iterator:
        parts.append(chunk.decode() if isinstance(chunk, bytes) else chunk)
    return parts


async def _chat_chunks(request: Any) -> list[str]:
    """跑一遍 /api/chat 的流式响应，收齐全部数据块。"""
    response = await _server().chat(request)
    return await _drain(response)


# ---------------------------------------------------------------------------
# C1 · 阈值错开
# ---------------------------------------------------------------------------


def test_01_限额先取整再比较_用不被5整除的预算堵取整缝隙():
    usage = context_usage([], CFG)
    assert usage["nudge_limit"] == NUDGE_LIMIT == int(BUDGET * 0.80)
    assert usage["budget_limit"] == BUDGET_LIMIT == int(BUDGET * 0.90)
    # 不给 nudge_threshold 时默认 0.80
    assert context_usage([], {"max_tokens": BUDGET, "compress_threshold": 0.90})["nudge_limit"] == NUDGE_LIMIT
    # 取整缝隙：104857 / 131072 ≈ 0.79999，按比值判在线下；按整数限额判在线上
    assert NUDGE_LIMIT / BUDGET < 0.80
    assert context_usage(_exact_est(NUDGE_LIMIT), CFG)["near_limit"] is True
    assert context_usage(_exact_est(NUDGE_LIMIT - 1), CFG)["near_limit"] is False
    # 两个限额都是整数
    assert isinstance(usage["nudge_limit"], int) and isinstance(usage["budget_limit"], int)


def test_02_估算落在两线之间_兜底不触发_提醒为真():
    for est in (NUDGE_LIMIT, 106_000, BUDGET_LIMIT - 1):
        info, usage = _run_fallback(_exact_est(est))
        assert info.compressed is False, est
        assert usage["near_limit"] is True, est


def test_03_估算低于提醒线_提醒为假():
    for est in (0, 1_000, NUDGE_LIMIT - 1):
        info, usage = _run_fallback(_exact_est(est))
        assert info.compressed is False, est
        assert usage["near_limit"] is False, est


def _over_budget(old_round_chars: int, recent_round_chars: int) -> list[dict[str, Any]]:
    """前 10 轮各 old_round_chars×2 字符，最近 2 轮各 recent_round_chars×2 字符。"""
    return _dialog([(old_round_chars, old_round_chars)] * 10 + [(recent_round_chars, recent_round_chars)] * 2)


def test_04_估算高于兜底线且兜底压到提醒线以下_兜底触发_提醒为假():
    msgs = _over_budget(old_round_chars=12_000, recent_round_chars=20)
    assert estimate_tokens(msgs, chars_per_token=2) == 120_040 > BUDGET_LIMIT
    info, usage = _run_fallback(msgs)
    assert info.compressed is True
    assert usage["near_limit"] is False
    assert usage["est_tokens"] == info.est_tokens_after < NUDGE_LIMIT


def test_05_估算高于兜底线而压后仍不低于提醒线_兜底触发_提醒为真():
    # 保留的最近两轮自身就超过提醒线：兜底压不动
    msgs = _over_budget(old_round_chars=100, recent_round_chars=60_000)
    assert estimate_tokens(msgs, chars_per_token=2) == 121_000 > BUDGET_LIMIT
    info, usage = _run_fallback(msgs)
    assert info.compressed is True
    assert usage["near_limit"] is True
    assert usage["est_tokens"] == info.est_tokens_after >= NUDGE_LIMIT


def test_06_恰好等于两道限额():
    # 等于提醒线：提醒为真
    info, usage = _run_fallback(_exact_est(NUDGE_LIMIT))
    assert info.compressed is False
    assert usage["near_limit"] is True
    # 等于兜底线：兜底不触发（严格大于才兜底）、提醒为真
    info, usage = _run_fallback(_exact_est(BUDGET_LIMIT))
    assert info.compressed is False
    assert usage["near_limit"] is True
    assert usage["est_tokens"] == BUDGET_LIMIT
    # 多一个估算 token 才兜底
    info, _usage = _run_fallback(_exact_est(BUDGET_LIMIT + 1))
    assert info.compressed is True


_ROOT = Path(__file__).resolve().parents[1]


def test_06b_提醒线配得不低_服务拒绝加载而不是让提醒悄悄变成零():
    """提醒线必须低于兜底线。

    配反了，机械兜底先触发、压完的估算落不进提醒窗口——C1 失效，而且不报任何错。
    所以在加载服务模块时就校验：起不来比悄悄失效好。
    但只管显式配置的提醒线：没配的话默认值自己给兜底线让路，不能因为一个用户没配过的值，
    让把兜底线配在 0.80 以下的既有部署升级后起不来。
    """
    from tools.context_compress import resolve_nudge_threshold, threshold_error

    assert threshold_error({}) is None
    assert threshold_error(None) is None
    assert threshold_error({"compress_threshold": 0.90, "nudge_threshold": 0.80}) is None
    for bad in (
        {"compress_threshold": 0.9, "nudge_threshold": 0.9},
        {"compress_threshold": 0.8, "nudge_threshold": 0.95},
        {"compress_threshold": 0.7, "nudge_threshold": 0.8},
        {"nudge_threshold": 0},
        {"nudge_threshold": -0.1},
        {"nudge_threshold": "多数"},
        {"nudge_threshold": float("inf")},
        {"compress_threshold": "兜底", "nudge_threshold": 0.8},
        {"compress_threshold": float("inf")},
        # 兜底线 <= 0：budget_limit 会变成 0/负数，任何非空会话都触发机械兜底，提醒窗口一起失效
        {"compress_threshold": 0},
        {"compress_threshold": -0.5},
        {"compress_threshold": 0, "nudge_threshold": 0.7},
    ):
        assert threshold_error(bad) is not None, bad
    message = threshold_error({"compress_threshold": 0.8, "nudge_threshold": 0.95})
    assert "0.95" in message and "0.8" in message  # 说清是哪两个数

    # 没配提醒线：默认 0.80 低于兜底线时就是 0.80；不低于的话按兜底线的九成取。空值当作没配
    assert resolve_nudge_threshold({}) == (0.80, False)
    assert resolve_nudge_threshold({"compress_threshold": 0.90}) == (0.80, False)
    assert resolve_nudge_threshold({"compress_threshold": 0.7}) == (0.63, True)
    assert resolve_nudge_threshold({"compress_threshold": 0.7, "nudge_threshold": None}) == (0.63, True)
    assert resolve_nudge_threshold({"compress_threshold": 0.7, "nudge_threshold": 0.5}) == (0.5, False)
    assert threshold_error({"compress_threshold": 0.7}) is None
    assert threshold_error({"compress_threshold": 0.7, "nudge_threshold": None}) is None
    # 兜底线 0.7、没配提醒线：提醒线让到 0.63，估算 700 落在 [630, 700] 的窗口里——提醒为真，兜底不触发
    cfg_low = {"max_tokens": 1000, "compress_threshold": 0.7}
    out, info = compress_context(_exact_est(700), cfg_low)
    usage = context_usage(out, cfg_low, compression=info)
    assert info.compressed is False and usage["budget_limit"] == 700
    assert usage["nudge_limit"] == 630 and usage["near_limit"] is True

    # 服务模块加载时校验。两种改过配置的情形：
    #   提醒线 0.95 高于兜底线 0.90 —— 两个都显式配了、冲突，拒绝加载并说明原因；
    #   兜底线 0.70、没配提醒线 —— 既有部署的样子，照常加载，提醒线让到 0.63
    script = (
        "import sys, yaml\n"
        f"sys.path.insert(0, {str(_ROOT)!r})\n"
        "real = yaml.safe_load\n"
        "def with_context(change):\n"
        "    def patched(stream):\n"
        "        cfg = real(stream) or {}\n"
        "        change(cfg.setdefault('context', {}))\n"
        "        return cfg\n"
        "    return patched\n"
        "def try_import():\n"
        "    sys.modules.pop('server', None)  # 上一次加载成功会留下缓存，下一次就不会再读配置了\n"
        "    try:\n"
        "        import server\n"
        "    except SystemExit as exc:\n"
        "        print('REFUSED:', exc)\n"
        "    else:\n"
        "        limits = server._context_limits()\n"
        "        print('LOADED', limits['nudge_threshold'], limits['compress_threshold'])\n"
        "yaml.safe_load = with_context(lambda ctx: ctx.__setitem__('nudge_threshold', 0.95))\n"
        "try_import()\n"
        "def old_deployment(ctx):\n"
        "    ctx['compress_threshold'] = 0.7\n"
        "    ctx.pop('nudge_threshold', None)\n"
        "yaml.safe_load = with_context(old_deployment)\n"
        "try_import()\n"
        "yaml.safe_load = with_context(lambda ctx: ctx.__setitem__('compress_threshold', 0))\n"
        "try_import()\n"
    )
    proc = subprocess.run(
        [sys.executable, "-c", script],
        capture_output=True,
        text=True,
        encoding="utf-8",
        env={**os.environ, "PYTHONIOENCODING": "utf-8"},
        cwd=str(_ROOT),
        timeout=120,
    )
    assert proc.returncode == 0, proc.stderr[-1500:]
    lines = [line for line in proc.stdout.splitlines() if line.startswith(("REFUSED:", "LOADED"))]
    assert len(lines) == 3, proc.stdout + proc.stderr[-800:]
    assert lines[0].startswith("REFUSED:") and "0.95" in lines[0], lines[0]
    assert lines[1] == "LOADED 0.63 0.7", lines[1]
    assert lines[2].startswith("REFUSED:") and "必须大于 0" in lines[2], lines[2]
    assert "0.63" in proc.stderr  # 让了路要说一声


def test_07_压缩前压缩后两组数_口径一致():
    msgs = _over_budget(old_round_chars=12_000, recent_round_chars=20)
    before = estimate_tokens(msgs, chars_per_token=2)
    out, info = compress_context(msgs, CFG)
    usage = context_usage(out, CFG, compression=info)
    assert info.compressed is True
    assert usage["est_tokens_before"] == info.est_tokens_before == before
    assert usage["est_tokens"] == info.est_tokens_after == estimate_tokens(out, chars_per_token=2)
    assert isinstance(usage["est_tokens_before"], int)
    assert isinstance(usage["est_tokens"], int)
    assert usage["pct_of_budget_before"] == round(before / BUDGET * 100, 1)
    assert usage["pct_of_budget"] == round(usage["est_tokens"] / BUDGET * 100, 1)

    # 兜底没触发：两组数相等
    quiet = _exact_est(100_000)
    out2, info2 = compress_context(quiet, CFG)
    usage2 = context_usage(out2, CFG, compression=info2)
    assert usage2["est_tokens_before"] == usage2["est_tokens"] == 100_000
    assert usage2["pct_of_budget_before"] == usage2["pct_of_budget"]

    # 旧式调用（不传 compression）：压缩前那组按当前估算给
    usage3 = context_usage(quiet, CFG)
    assert usage3["est_tokens_before"] == usage3["est_tokens"] == 100_000

    # 原有键值不变
    assert usage3["budget_tokens"] == BUDGET
    assert usage3["budget_limit"] == BUDGET_LIMIT
    assert usage3["model_max_tokens"] == 1_000_000


def test_08_陪伴轨任何用量都无提醒_不暴露压缩工具():
    base = [{"type": "function", "function": {"name": "get_current_time", "parameters": {}}}]
    companion_tools = [
        t["function"]["name"]
        for t in with_compress_dialog_tool([*base, compress_dialog_tool_spec()], chat_mode="companion")
    ]
    dev_tools = [
        t["function"]["name"]
        for t in with_compress_dialog_tool([*base, compress_dialog_tool_spec()], chat_mode="dev")
    ]
    assert "compress_dialog" not in companion_tools
    assert "compress_dialog" in dev_tools

    for est in (0, 100_000, NUDGE_LIMIT, 110_000, BUDGET_LIMIT, 130_000):
        info, usage = _run_fallback(_exact_est(est))
        expected_nudge = usage["est_tokens"] >= NUDGE_LIMIT
        assert usage["near_limit"] is expected_nudge, est
        assert near_limit_nudge_text(chat_mode="companion", usage_meta=usage) == "", est
        assert near_limit_nudge_text(chat_mode="dev", usage_meta=usage) == (
            NEAR_LIMIT_NUDGE if expected_nudge else ""
        ), est


def test_09_同步与流式两处入口的判定结果一致(monkeypatch: pytest.MonkeyPatch):
    from tools.chat_pipeline import run_chat_turn

    server = _server()
    monkeypatch.setattr(server, "CONTEXT_CFG", CFG)
    monkeypatch.setattr(
        "server.inject_memory",
        lambda messages, **_kwargs: (messages, [], dict(_RETRIEVAL_IDLE)),
    )

    captured: dict[str, dict[str, Any]] = {}

    def fake_loop(name: str):
        async def run(api_messages: list[dict[str, Any]], **kwargs: Any) -> Any:
            captured[name] = {"api_messages": api_messages, **kwargs}
            yield "data: [DONE]\n\n"

        return run

    monkeypatch.setattr(server, "stream_agent_loop", fake_loop("stream"))
    monkeypatch.setattr("tools.agent_loop.stream_agent_loop", fake_loop("sync"))

    cases = {
        100_000: (False, False),
        NUDGE_LIMIT: (True, False),
        110_000: (True, False),
        BUDGET_LIMIT: (True, False),
        130_000: (False, True),
    }
    for est, (near_limit, fallback_fired) in cases.items():
        captured.clear()
        # 结尾那句「在吗」占 2 字符 = 1 个估算 token，前缀里减掉，总量恰为 est
        messages = [*_exact_est(est - 1), {"role": "user", "content": "在吗"}]
        assert estimate_tokens(messages, chars_per_token=2) == est
        asyncio.run(
            _chat_chunks(
                server.ChatRequest(
                    messages=messages, mode="dev", session_key="web-x", skip_memory=True
                )
            )
        )
        sync = asyncio.run(run_chat_turn(messages, chat_mode="dev", session_key="web-x"))
        stream = captured["stream"]
        turn = captured["sync"]
        assert turn["usage_meta"] == sync["meta"]["context_usage"], est
        assert stream["usage_meta"] == turn["usage_meta"], est
        assert stream["compress_meta"] == turn["compress_meta"] == sync["meta"]["compression"], est
        usage = stream["usage_meta"]
        assert usage["near_limit"] is near_limit, est
        assert stream["compress_meta"]["compressed"] is fallback_fired, est
        assert usage["nudge_limit"] == NUDGE_LIMIT and usage["budget_limit"] == BUDGET_LIMIT, est


# ---------------------------------------------------------------------------
# C3 / C4 / C5 · 归档事件、摘要块、跨轮承接
# ---------------------------------------------------------------------------

_SUMMARY = "用户确认了决策甲与决策乙；约束是先写测试；未完成：补 README。"
_SYSTEM = "你是对影。"

# 摘要块的全部面貌：标记、标题、说明、summary 原样、原文引用。除此之外没有别的字符。
_DIGEST_TEMPLATE = re.compile(
    re.escape(DIGEST_START)
    + r"\n"
    + re.escape(MODEL_DIGEST_TITLE)
    + r"\n\n"
    + re.escape(MODEL_DIGEST_LEDE)
    + r"\n\n(?P<summary>.+)\n\n"
    + r"> 原文归档：(?P<date>\d{4}-\d{2}-\d{2}) · 事件 (?P<at>\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})"
    + r" · 会话 (?P<session>.+?) · 编号 (?P<event_id>[0-9a-f]+)\n"
    + re.escape(DIGEST_END),
    re.S,
)
_ABSOLUTE_PATH = re.compile(r"[A-Za-z]:[\\/]|(?<![\w.\-/])/(?:[\w.\-]+/)+[\w.\-]+")


def _last_event(path: str) -> dict[str, Any]:
    lines = Path(path).read_text(encoding="utf-8").strip().split("\n")
    return json.loads(lines[-1])


def _tool_call(cid: str, name: str) -> dict[str, Any]:
    return {
        "role": "assistant",
        "content": "",
        "tool_calls": [{"id": cid, "function": {"name": name, "arguments": "{}"}}],
    }


def _regress_working() -> list[dict[str, Any]]:
    """回归锁的输入：头部 system、落在旧轮里的中段 system、两个 tool 原子单元。"""
    return [
        {"role": "system", "content": "头部人设"},
        {"role": "user", "content": "问题0"},
        {"role": "assistant", "content": "回答0"},
        {"role": "system", "content": "中段提醒：路径/tmp/old"},
        {"role": "user", "content": "问题1"},
        _tool_call("c1", "search_log"),
        {"role": "tool", "tool_call_id": "c1", "content": "日志片段"},
        {"role": "assistant", "content": "回答1"},
        {"role": "user", "content": "问题2"},
        {"role": "assistant", "content": "回答2"},
        {"role": "user", "content": "查一下"},
        _tool_call("c2", "read_file"),
        {"role": "tool", "tool_call_id": "c2", "content": "文件内容"},
        {"role": "assistant", "content": "查完了"},
    ]


def test_07b_两组数与同轮归档事件的压缩前后估算_逐值相等(tmp_path: Path):
    archive_dir = str(tmp_path / "arch-est")

    # 兜底触发过的那一轮：归档事件的「压缩前估算」就是 context_usage 的兜底后估算
    msgs = [{"role": "system", "content": _SYSTEM}, *_over_budget(12_000, 20)]
    out, info = compress_context(msgs, CFG)
    usage = context_usage(out, CFG, compression=info)
    assert info.compressed is True
    assert usage["est_tokens_before"] > BUDGET_LIMIT >= usage["est_tokens"]
    working = copy.deepcopy(out)
    ok, stats = apply_model_compression(
        working,
        _SUMMARY,
        keep_last_rounds=1,
        session_key="same-turn",
        archive_dir=archive_dir,
        est_tokens_before=usage["est_tokens"],
        chars_per_token=usage["chars_per_token"],
    )
    assert ok is True
    event = _last_event(stats["archive_path"])
    assert event["est_tokens_before"] == usage["est_tokens"]
    assert event["est_tokens_after"] == estimate_tokens(working, chars_per_token=2)

    # 兜底没触发的轮：两组数相等，归档事件的压缩前估算与它们都相等
    quiet = context_usage(_exact_est(100_000), CFG)
    working = [{"role": "system", "content": _SYSTEM}, *_exact_est(100_000)]
    ok, stats = apply_model_compression(
        working,
        _SUMMARY,
        keep_last_rounds=1,
        session_key="quiet-turn",
        archive_dir=archive_dir,
        est_tokens_before=quiet["est_tokens"],
        chars_per_token=quiet["chars_per_token"],
    )
    assert ok is True
    event = _last_event(stats["archive_path"])
    assert event["est_tokens_before"] == quiet["est_tokens"] == quiet["est_tokens_before"]
    assert event["est_tokens_after"] == estimate_tokens(working, chars_per_token=2)


def test_07c_工具往返之后再压缩_归档事件的压缩前估算仍取进循环时的那一个(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
):
    """规格 C1：两组数与归档事件「一处算、两处用」——进循环之后不重算，工作副本已经变大也不重算。

    已知取舍（规格没写到，待维护者与校核方定）：模型先跑工具、把大段结果追加进工作副本，再压缩，
    归档事件的压缩前估算不含这一段，比压缩那一刻的实际规模小；压缩后估算却含——工具密集的
    轮里这两个数不好比。要改的是规格口径，实现不自行偏离。
    """
    long_tool_output = "工具输出" * 1500  # 6000 字符，恰好不被截断

    async def fake_execute(name: str, _arguments: Any) -> str:
        assert name == "get_current_time"
        return long_tool_output

    monkeypatch.setattr("tools.executor.execute_tool_async", fake_execute)

    at_compress: list[int] = []
    real_apply = tools.dialog_compress.apply_model_compression

    def spy(working: list[dict[str, Any]], *args: Any, **kwargs: Any) -> Any:
        at_compress.append(
            estimate_tokens(working, chars_per_token=float(kwargs.get("chars_per_token", 2.0)))
        )
        return real_apply(working, *args, **kwargs)

    monkeypatch.setattr("tools.dialog_compress.apply_model_compression", spy)

    time_call = [{"id": "call-time", "function": {"name": "get_current_time", "arguments": "{}"}}]
    turn = _run_turn(
        monkeypatch,
        tmp_path,
        messages=[*_dialog([(400, 400)] * 10), {"role": "user", "content": "继续"}],
        by_round=[time_call, _compress_call()],
    )

    loop_start = [json.loads(m) for m in turn["seen_stream"][0]]
    after_tools = [json.loads(m) for m in turn["seen_stream"][1]]
    assert after_tools[: len(loop_start)] == loop_start
    assert len(after_tools) == len(loop_start) + 2  # 模型那条 tool_calls 与工具结果

    first_meta = turn["stream_metas"][0]
    assert first_meta["compression"]["compressed"] is False
    assert first_meta["context"]["near_limit"] is False  # 安静窗口：没有提醒块掺进来
    assert len(at_compress) == 2, "流式与同步各压一次"

    lines = next(turn["archive"].glob("*.jsonl")).read_text(encoding="utf-8").strip().split("\n")
    events = [json.loads(line) for line in lines]
    assert len(events) == 2
    for event, actual in zip(events, at_compress):
        assert event["est_tokens_before"] == first_meta["context"]["est_tokens"]
        assert actual >= first_meta["context"]["est_tokens"] + 2999  # 偏低的就是这一段工具结果

    # 回到壳的那一份与归档事件是同一组数
    result = _compress_results(turn["stream_metas"])[-1]
    assert result["est_tokens_before"] == events[0]["est_tokens_before"]
    assert result["est_tokens_after"] == events[0]["est_tokens_after"]
    assert "dialog_compression" in turn["sync"]["meta"]


def test_10_旧式调用的回归锁_摘要块以外逐字节一致(tmp_path: Path):
    working = _regress_working()
    original = copy.deepcopy(working)
    archive_dir = tmp_path / "arch-regress"

    ok, stats = apply_model_compression(
        working, _SUMMARY, keep_last_rounds=2, session_key="regress", archive_dir=str(archive_dir)
    )

    assert ok is True
    event = _last_event(stats["archive_path"])
    # 归档哪些：旧轮原样（含中段 system 与 tool 原子单元）
    assert event["messages"] == original[1:8]
    # 保留哪些、保留的顺序
    assert working[1:] == original[8:]
    # 摘要块以外逐字节一致：头部人设原样，摘要追加在它尾部
    base, block = split_digest_block(working[0]["content"])
    assert base == original[0]["content"]
    assert working[0]["content"] == original[0]["content"] + "\n\n---\n\n" + block
    # 摘要块正文就是传入的 summary 原样；块内其余只有标题、取代声明、原文引用
    matched = _DIGEST_TEMPLATE.fullmatch(block)
    assert matched, block
    assert matched.group("summary") == _SUMMARY
    assert matched.group("session") == "regress"
    # 返回的统计信息原有键值不变（中段 system 开启新的一轮：共 4 轮，保留 2 轮、丢 2 轮）
    assert stats["archived_messages"] == 7
    assert stats["kept_rounds"] == 2
    assert stats["kept_units"] == 5
    assert stats["dropped_rounds"] == 2
    assert Path(stats["archive_path"]).parent == archive_dir
    # 归档行原有四字段的取值不变（时间戳除外）
    assert event["session"] == "regress"
    assert event["reason"] == "compress_dialog"
    assert re.fullmatch(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}", event["at"])
    assert event["messages"] == original[1:8]


def test_19_归档事件含C3全部字段_只读旧字段的读取方不受影响(tmp_path: Path):
    working = _regress_working()
    original = copy.deepcopy(working)
    ok, stats = apply_model_compression(
        working,
        _SUMMARY,
        keep_last_rounds=2,
        session_key="fields",
        archive_dir=str(tmp_path / "arch-fields"),
        est_tokens_before=4321,
        chars_per_token=2.0,
        model="fake-model",
    )
    assert ok is True
    event = _last_event(stats["archive_path"])
    # 原有四段仍在最前
    assert list(event)[:4] == ["at", "session", "reason", "messages"]
    assert event["summary"] == _SUMMARY
    assert event["archived_unit_ranges"] == [[0, 5]]
    assert event["kept_unit_ranges"] == [[6, 10]]
    assert event["archived_units"] == 6
    assert event["kept_units"] == 5
    assert event["trigger"] == "model"
    assert event["est_tokens_before"] == 4321
    assert event["est_tokens_after"] == estimate_tokens(working, chars_per_token=2)
    assert event["model"] == "fake-model"
    assert re.fullmatch(r"[0-9a-f]{12}", event["event_id"])
    # 只读旧字段的读取方：原有读法取到的值与改动前相同
    assert event["session"] == "fields"
    assert event["reason"] == "compress_dialog"
    assert event["messages"] == original[1:8]
    assert re.fullmatch(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}", event["at"])


def test_18_连续压缩五次_头部摘要块恰为一份且最新_被取代的各份在归档事件里(tmp_path: Path):
    archive_dir = tmp_path / "arch-chain"
    marks = "甲乙丙丁戊己庚辛壬癸"
    carried = ""
    prev_block = ""
    for i in range(5):
        dialog: list[dict[str, Any]] = []
        for r in range(6):
            dialog.append({"role": "user", "content": f"第{r}轮问题{marks[i]}"})
            dialog.append({"role": "assistant", "content": f"第{r}轮回答{marks[i]}"})
        working = attach_carried_digest(
            [{"role": "system", "content": "人设"}, *dialog], carried, archive_dir=str(archive_dir)
        )
        ok, stats = apply_model_compression(
            working,
            f"摘要{i}：已确认到第{i}步。",
            keep_last_rounds=2,
            session_key="chain",
            archive_dir=str(archive_dir),
        )
        assert ok is True, i

        content = working[0]["content"]
        assert content.count(DIGEST_START) == 1 and content.count(DIGEST_END) == 1, i
        base, carried = split_digest_block(content)
        assert base == "人设", i
        assert f"摘要{i}" in carried, i
        assert all(f"摘要{j}" not in carried for j in range(i)), i

        event = _last_event(stats["archive_path"])
        if i == 0:
            assert not event.get("superseded_digest")
        else:
            assert event["superseded_digest"] == prev_block, i
        prev_block = carried

    lines = (archive_dir / Path(stats["archive_path"]).name).read_text(encoding="utf-8").strip().split("\n")
    assert len(lines) == 5, "一次压缩仍是追加一行"


def test_20_摘要块自述不含绝对路径_引用可在归档中唯一定位(tmp_path: Path):
    archive_dir = tmp_path / "arch-with-a-long-nested" / "directory"
    working = _regress_working()
    ok, stats = apply_model_compression(
        working, _SUMMARY, keep_last_rounds=2, session_key="locate", archive_dir=str(archive_dir)
    )
    assert ok is True
    _base, block = split_digest_block(working[0]["content"])
    assert not _ABSOLUTE_PATH.search(block.replace(_SUMMARY, ""))
    assert str(archive_dir) not in block and stats["archive_path"] not in block
    assert ".jsonl" not in block

    ref = stats["archive_ref"]
    assert set(ref) == {"date", "at", "session", "event_id"}
    assert not _ABSOLUTE_PATH.search(_canonical(ref))
    found = locate_archive_event(ref, archive_dir=str(archive_dir))
    assert found is not None and found["summary"] == _SUMMARY

    # 同一会话紧接着再压一次（极可能落在同一秒）：靠编号仍能唯一定位
    ok, stats_b = apply_model_compression(
        _regress_working(), "另一份摘要", keep_last_rounds=2, session_key="locate", archive_dir=str(archive_dir)
    )
    assert ok is True
    assert locate_archive_event(ref, archive_dir=str(archive_dir))["summary"] == _SUMMARY
    assert locate_archive_event(stats_b["archive_ref"], archive_dir=str(archive_dir))["summary"] == "另一份摘要"

    # 归档被手工编辑或半行修复过：解析不了的、解析出来不是对象的（null、数字、字符串、数组），
    # 都当坏行跳过——不让一行脏数据挡住后面的事件，也不让回查整体报错
    archive_file = Path(stats["archive_path"])
    first_line, second_line = archive_file.read_text(encoding="utf-8").strip().split("\n")
    archive_file.write_text(
        "\n".join(["{半行", "null", first_line, "123", '"一段文字"', "[1, 2]", second_line, ""]),
        encoding="utf-8",
    )
    assert locate_archive_event(ref, archive_dir=str(archive_dir))["summary"] == _SUMMARY
    assert locate_archive_event(stats_b["archive_ref"], archive_dir=str(archive_dir))["summary"] == "另一份摘要"

    # 引用必须带编号与会话键。升级前的归档事件没有编号：缺编号的引用会拿 None == None 命中它们，
    # 同一会话有多条旧事件时要么分不清是哪一条，要么直接报「引用不唯一」
    legacy = json.loads(first_line)
    legacy.pop("event_id")
    with archive_file.open("a", encoding="utf-8") as fh:
        fh.write(json.dumps(legacy, ensure_ascii=False) + "\n")
        fh.write(json.dumps(legacy, ensure_ascii=False) + "\n")
    for broken in (
        {k: v for k, v in ref.items() if k != "event_id"},
        {**ref, "event_id": None},
        {**ref, "event_id": ""},
        {**ref, "event_id": 123},
        {k: v for k, v in ref.items() if k != "session"},
        {**ref, "session": None},
    ):
        assert locate_archive_event(broken, archive_dir=str(archive_dir)) is None, broken
    assert locate_archive_event(ref, archive_dir=str(archive_dir))["summary"] == _SUMMARY

    # 引用会随响应回到壳、将来还会从壳手里传回来：日期只认 YYYY-MM-DD，不许它带着
    # 路径分隔符或绝对路径逃出归档目录
    (tmp_path / "secret.jsonl").write_text('{"leak": true}\n', encoding="utf-8")
    for evil_date in (
        "../../secret",
        "../secret",
        "secret",
        "/secret",
        "C:\\secret",
        "2026-12-05/../../secret",
        "2026-12-05\\..\\..\\secret",
        "",
        "..",
    ):
        assert locate_archive_event({**ref, "date": evil_date}, archive_dir=str(archive_dir)) is None, evil_date
    assert locate_archive_event(None, archive_dir=str(archive_dir)) is None
    assert locate_archive_event("not-a-ref", archive_dir=str(archive_dir)) is None


def test_26_模型压缩的摘要块标题与兜底的不同_兜底的标题与说明句不动(tmp_path: Path):
    working = _regress_working()
    ok, _stats = apply_model_compression(
        working, _SUMMARY, keep_last_rounds=2, session_key="title", archive_dir=str(tmp_path / "arch-title")
    )
    assert ok is True
    _base, model_block = split_digest_block(working[0]["content"])

    out, info = compress_context(_over_budget(12_000, 20), CFG)
    assert info.compressed is True
    fallback_block = out[0]["content"]

    assert MODEL_DIGEST_TITLE in model_block
    assert MODEL_DIGEST_TITLE not in fallback_block
    assert "## [对话摘要 · 已压缩]" in fallback_block
    assert "## [对话摘要 · 已压缩]" not in model_block
    # 兜底的标题与说明句逐字不变
    assert fallback_block.startswith(
        "## [对话摘要 · 已压缩]\n\n以下是更早对话的压缩摘要，细节以最近几轮为准。\n\n"
    )


# ---------------------------------------------------------------------------
# C2 · 压缩结果随响应返回
# ---------------------------------------------------------------------------


def _history(rounds: int = 6) -> list[dict[str, Any]]:
    msgs: list[dict[str, Any]] = []
    for i in range(rounds):
        msgs.append({"role": "user", "content": f"问题{i}"})
        msgs.append({"role": "assistant", "content": f"回答{i}"})
    return msgs


def _compress_call(
    summary: str = _SUMMARY, keep_last_rounds: int = 2, **extra: Any
) -> list[dict[str, Any]]:
    arguments: dict[str, Any] = {"summary": summary, "keep_last_rounds": keep_last_rounds, **extra}
    return [
        {
            "id": "call-compress",
            "function": {
                "name": "compress_dialog",
                "arguments": json.dumps(arguments, ensure_ascii=False),
            },
        }
    ]


def _quiet_server(monkeypatch: pytest.MonkeyPatch, *, context_cfg: dict[str, Any] | None = None) -> Any:
    """把检索换成固定人设前缀，避免测试去读真实记忆库。"""
    server = _server()
    if context_cfg is not None:
        monkeypatch.setattr(server, "CONTEXT_CFG", context_cfg)
    monkeypatch.setattr(
        "server.inject_memory",
        lambda messages, **_kwargs: (
            [{"role": "system", "content": _SYSTEM}, *[m for m in messages if m["role"] != "system"]],
            [],
            dict(_RETRIEVAL_IDLE),
        ),
    )
    return server


def _wire_model(
    monkeypatch: pytest.MonkeyPatch,
    server: Any,
    tool_calls: list[dict[str, Any]] | None,
    tools_seen: list[list[str]] | None = None,
    *,
    by_round: list[list[dict[str, Any]]] | None = None,
) -> list[list[str]]:
    """agent_loop 的服务端依赖换成替身；模型第一次调用发 tool_calls，之后直接回正文。

    ``by_round``：按调用次序给每一轮的 tool_calls（空批表示这一轮直接回正文），用完之后都回正文。

    返回模型每次调用看到的工作副本（逐条序列化）；传了 ``tools_seen`` 就同时记下每次的工具名清单。
    """
    monkeypatch.setattr(
        server,
        "tool_definitions",
        lambda **_kwargs: [{"type": "function", "function": {"name": "get_current_time", "parameters": {}}}],
    )
    monkeypatch.setattr("tools.server_tool_run.server_factual_tool_traces", lambda *_a, **_k: ([], None))

    async def no_action(*_a: Any, **_k: Any) -> Any:
        return [], None

    monkeypatch.setattr("tools.server_action_tool_run.server_action_tool_traces", no_action)
    monkeypatch.setattr("tools.memory_prefetch.ensure_log_search", lambda *_a, **_k: (None, []))

    seen: list[list[str]] = []
    state = {"n": 0}

    async def fake_complete(working: list[dict[str, Any]], tools=None, tool_choice=None, llm_cfg=None):
        seen.append([_canonical(m) for m in working])
        if tools_seen is not None:
            tools_seen.append([t["function"]["name"] for t in (tools or [])])
        state["n"] += 1
        batch: list[dict[str, Any]] | None = None
        if by_round is not None:
            if state["n"] <= len(by_round):
                batch = by_round[state["n"] - 1]
        elif state["n"] == 1 and tool_calls:
            batch = tool_calls
        if batch:
            return {"choices": [{"message": {"role": "assistant", "content": "", "tool_calls": batch}}]}
        return {"choices": [{"message": {"role": "assistant", "content": "好"}}]}

    async def fake_stream(*_a: Any, **_k: Any):
        yield 'data: {"choices":[{"delta":{"content":"好"}}]}\n\n'
        yield "data: [DONE]\n\n"

    monkeypatch.setattr(server, "complete_deepseek", fake_complete)
    monkeypatch.setattr(server, "stream_deepseek", fake_stream)
    return seen


def _metas_from_chunks(chunks: list[str]) -> list[dict[str, Any]]:
    metas: list[dict[str, Any]] = []
    for chunk in chunks:
        for line in chunk.split("\n"):
            if not line.startswith("data: ") or "[DONE]" in line:
                continue
            payload = json.loads(line[6:].strip())
            if "duiying_meta" in payload:
                metas.append(payload["duiying_meta"])
    return metas


def _run_turn(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    *,
    messages: list[dict[str, Any]],
    tool_calls: list[dict[str, Any]] | None = None,
    mode: str = "dev",
    session_key: str = "web-x",
    carried_digest: str = "",
    context_cfg: dict[str, Any] | None = None,
    by_round: list[list[dict[str, Any]]] | None = None,
) -> dict[str, Any]:
    """同一份输入分别走流式入口（/api/chat）与同步入口（run_chat_turn）。"""
    from tools.chat_pipeline import run_chat_turn

    server = _quiet_server(monkeypatch, context_cfg=context_cfg)
    # 同一测试里的几次调用共用一个归档目录：回落摘要要做等价校验，得能在归档里找回对应事件
    archive = tmp_path / "archive"
    monkeypatch.setattr("tools.dialog_compress.resolve_archive_dir", lambda: str(archive))

    tools_stream: list[list[str]] = []
    seen_stream = _wire_model(monkeypatch, server, tool_calls, tools_stream, by_round=by_round)
    chunks = asyncio.run(
        _chat_chunks(
            server.ChatRequest(
                messages=copy.deepcopy(messages),
                mode=mode,
                session_key=session_key,
                skip_memory=True,
                carried_digest=carried_digest,
            )
        )
    )
    tools_sync: list[list[str]] = []
    seen_sync = _wire_model(monkeypatch, server, tool_calls, tools_sync, by_round=by_round)
    sync = asyncio.run(run_chat_turn(copy.deepcopy(messages), chat_mode=mode, session_key=session_key))
    return {
        "stream_metas": _metas_from_chunks(chunks),
        "sync": sync,
        "seen_stream": seen_stream,
        "seen_sync": seen_sync,
        "tools_stream": tools_stream,
        "tools_sync": tools_sync,
        "archive": archive,
    }


def _compress_results(metas: list[dict[str, Any]]) -> list[dict[str, Any]]:
    return [m["dialog_compression"] for m in metas if "dialog_compression" in m]


def test_21_一轮内未发生模型压缩_响应元信息不带压缩结果(monkeypatch: pytest.MonkeyPatch, tmp_path: Path):
    messages = [*_history(), {"role": "user", "content": "继续"}]

    # 模型没调用 compress_dialog
    turn = _run_turn(monkeypatch, tmp_path, messages=messages)
    assert turn["stream_metas"]
    assert _compress_results(turn["stream_metas"]) == []
    assert "dialog_compression" not in turn["sync"]["meta"]

    # 调用了但被拒绝（保留轮数超过现有轮数 → 轮数不足）
    turn = _run_turn(monkeypatch, tmp_path, messages=messages, tool_calls=_compress_call(keep_last_rounds=99))
    assert _compress_results(turn["stream_metas"]) == []
    assert "dialog_compression" not in turn["sync"]["meta"]
    assert not list(turn["archive"].glob("*.jsonl"))


def test_22_归档成功_响应里的压缩后消息列表与服务端归档后的工作副本逐字节一致(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
):
    after_archive: list[str] = []
    real_apply = tools.dialog_compress.apply_model_compression

    def spy(working: list[dict[str, Any]], *args: Any, **kwargs: Any) -> Any:
        ok, stats = real_apply(working, *args, **kwargs)
        after_archive.append(_canonical(working))  # 归档刚完成、本轮其余消息还没追加
        return ok, stats

    monkeypatch.setattr("tools.dialog_compress.apply_model_compression", spy)
    messages = [*_history(), {"role": "user", "content": "继续"}]
    turn = _run_turn(monkeypatch, tmp_path, messages=messages, tool_calls=_compress_call())

    # 流式入口：一次成功的压缩只随它发生后的第一个元信息事件发一次。整份工作副本可能很大，
    # 工具循环里每个事件都带一遍、循环后的几个事件再各带一遍，是成倍的浪费
    stream_results = _compress_results(turn["stream_metas"])
    assert len(stream_results) == 1
    assert len(turn["stream_metas"]) >= 2, "循环之后还有元信息事件——它们不再重复带"
    result = stream_results[0]
    assert _canonical(result["messages"]) == after_archive[0]
    # 同步入口
    sync_result = turn["sync"]["meta"]["dialog_compression"]
    assert _canonical(sync_result["messages"]) == after_archive[1]

    # 结果的形状：原样列表 + 给壳用的采纳包 + 归档引用
    assert result["dropped"] == 10
    assert result["history"] == [
        {"role": "user", "content": "问题5"},
        {"role": "assistant", "content": "回答5"},
        {"role": "user", "content": "继续"},
    ]
    assert result["summary"] == _SUMMARY
    _base, block = split_digest_block(result["messages"][0]["content"])
    assert result["digest"] == block
    assert _DIGEST_TEMPLATE.fullmatch(result["digest"])
    assert result["est_tokens_before"] == turn["stream_metas"][0]["context"]["est_tokens"]
    assert result["est_tokens_after"] == estimate_tokens(result["messages"], chars_per_token=2)
    # 绝对路径不出门：归档引用只有日期、事件时间、会话键、编号
    assert set(result["archive"]) == {"date", "at", "session", "event_id"}
    assert result["archive"]["session"] == "web-x"
    assert not _ABSOLUTE_PATH.search(_canonical(result))


def test_22d_同一轮内连续两次压缩成功_各随其后第一个元信息事件发一次_最新一次在后(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
):
    """「只发一次」是按次算的：第二次压缩成功，新的一份要再发一次，否则壳采纳的是被取代的旧摘要。"""
    turn = _run_turn(
        monkeypatch,
        tmp_path,
        messages=[*_history(), {"role": "user", "content": "继续"}],
        by_round=[_compress_call("第一份摘要", 3), _compress_call("第二份摘要", 1)],
    )
    stream_results = _compress_results(turn["stream_metas"])
    assert [r["summary"] for r in stream_results] == ["第一份摘要", "第二份摘要"]
    assert len(turn["stream_metas"]) >= 3, "两次工具轮＋循环后的日志事件；带结果的只有前两个"
    latest = stream_results[-1]
    assert latest["digest"].count(DIGEST_START) == 1 and "第二份摘要" in latest["digest"]
    # 头部只剩新的一份：旧摘要随第二次压缩并入归档。本轮的两次工具调用记录属于当前轮，照常保留
    systems = [m for m in latest["messages"] if m.get("role") == "system"]
    assert len(systems) == 1 and "第一份摘要" not in systems[0]["content"]
    assert sum((m.get("content") or "").count(DIGEST_START) for m in latest["messages"]) == 1
    assert any(m.get("tool_calls") for m in latest["messages"])
    # 同步入口的 meta 带的也是最后一次
    assert turn["sync"]["meta"]["dialog_compression"]["summary"] == "第二份摘要"
    lines = next(turn["archive"].glob("*.jsonl")).read_text(encoding="utf-8").strip().split("\n")
    events = [json.loads(line) for line in lines]
    assert [e["summary"] for e in events] == ["第一份摘要", "第二份摘要"] * 2
    assert events[1]["superseded_digest"] == stream_results[0]["digest"]


def test_22e_真实入口_结构化摘要与范围提名一路走通_账目与摘要块对得上(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
):
    """模型调用 → 参数解析 → 归档记账 → 响应里的压缩结果，四个环节读同一套参数。

    历史 6 轮 + 一句未回；keep_last_rounds=2 保留最后两轮（单元 10–12），
    再提名 [[0, 1]]：保留 = 单元 0、1、10、11、12，归档 2–9。
    """
    turn = _run_turn(
        monkeypatch,
        tmp_path,
        messages=[*_history(), {"role": "user", "content": "继续"}],
        tool_calls=_compress_call(
            "结构化摘要",
            2,
            task_state=_TASK_STATE,
            done="跑通了真实入口",
            keep_units=[[0, 1]],
        ),
    )
    result = _compress_results(turn["stream_metas"])[-1]

    # 摘要块：状态小节在前，done 紧随其后，正文摘要最后
    _base, block = split_digest_block(result["digest"])
    for section, text in _TASK_STATE.items():
        assert section in block and text in block
    assert "跑通了真实入口" in block
    assert block.index(TASK_STATE_TITLE) < block.index(DONE_TITLE) < block.index("结构化摘要")

    # 账目：结构化小节与区间一起入账。单元 13 是模型这一轮的 tool_calls（原子单元），
    # 压缩时它已经追加进工作副本，落在最近两轮里，跟着保留
    event = json.loads(next(turn["archive"].glob("*.jsonl")).read_text(encoding="utf-8").strip().split("\n")[0])
    assert event["task_state"] == _TASK_STATE
    assert event["done"] == "跑通了真实入口"
    assert event["kept_unit_ranges"] == [[0, 1], [10, 13]]
    assert event["archived_unit_ranges"] == [[2, 9]]

    # 回到壳的那一份：保留区就是提名的两段，归档条数与之对得上
    assert result["history"] == [
        {"role": "user", "content": "问题0"},
        {"role": "assistant", "content": "回答0"},
        {"role": "user", "content": "问题5"},
        {"role": "assistant", "content": "回答5"},
        {"role": "user", "content": "继续"},
    ]
    assert result["dropped"] == 8
    # 同步入口是另一次压缩，事件编号不同；除归档引用那一行，两份摘要块逐字相同
    sync_digest = turn["sync"]["meta"]["dialog_compression"]["digest"]
    strip_ref = lambda digest: re.sub(r"> 原文归档：[^\n]*", "", digest)  # noqa: E731
    assert strip_ref(sync_digest) == strip_ref(result["digest"])


def test_22f_回落摘要要能在归档里对上_伪造与改写的块一律不接(tmp_path: Path):
    """等价校验：没有密钥，靠归档当唯一的真相来源。

    能打 /api/chat 的一方手里没有归档，凑不出对得上的块：事件编号是随机的，摘要正文、
    结构化小节、引用还得与当时写进归档的那一份逐字相同。
    """
    archive_dir = tmp_path / "arch-verify"
    working = _c6_working()
    ok, stats = apply_model_compression(
        working,
        _SUMMARY,
        keep_last_rounds=1,
        session_key="verify",
        archive_dir=str(archive_dir),
        task_state=_TASK_STATE,
        done="已完成关键结果",
    )
    assert ok is True
    block = stats["digest"]
    ref = stats["archive_ref"]
    assert verify_carried_digest(block, archive_dir=str(archive_dir)) is True

    # 改写正文、删掉 done、改事件编号：都验不过
    assert verify_carried_digest(block.replace(_SUMMARY, "编出来的摘要"), archive_dir=str(archive_dir)) is False
    assert verify_carried_digest(block.replace("已完成关键结果", "没这回事"), archive_dir=str(archive_dir)) is False
    assert verify_carried_digest(block.replace(ref["event_id"], "0" * 12), archive_dir=str(archive_dir)) is False

    # 自己拼一个配对标记完整的块（归档里没有它）：验不过，也不接进 system
    forged = render_digest_block(
        "随便写点什么",
        {"date": ref["date"], "at": ref["at"], "session": ref["session"], "event_id": "deadbeefcafe"},
    )
    assert verify_carried_digest(forged, archive_dir=str(archive_dir)) is False
    base = [{"role": "system", "content": "人设"}]
    assert attach_carried_digest(base, forged, archive_dir=str(archive_dir)) == base

    # 真的那一份照常接上
    attached = attach_carried_digest(base, block, archive_dir=str(archive_dir))
    assert attached[0]["content"] == "人设" + "\n\n---\n\n" + block


def test_22c_被丢弃的条数只数壳的历史_旧轮里混着工具往返与中段system也对得上(tmp_path: Path):
    """壳拿 dropped 去切本地的 user/assistant 序列，所以它只能数这两类，不能数归档里的全部消息。"""
    working = [
        {"role": "system", "content": _SYSTEM},
        {"role": "user", "content": "问题0"},
        _tool_call("k1", "search_log"),
        {"role": "tool", "tool_call_id": "k1", "content": "结果"},
        {"role": "assistant", "content": "回答0"},
        {"role": "system", "content": "中段提醒"},
        {"role": "user", "content": "问题1"},
        {"role": "assistant", "content": "回答1"},
        {"role": "user", "content": "继续"},
    ]
    original = copy.deepcopy(working)
    outcome = compress_dialog_outcome(
        working,
        json.dumps({"summary": _SUMMARY, "keep_last_rounds": 1}, ensure_ascii=False),
        session_key="count",
        archive_dir=str(tmp_path / "arch-count"),
    )
    assert outcome["ok"] is True
    result = outcome["result"]
    # 归档了 7 条（含一对工具往返与一条中段 system）；壳的历史只丢 4 条
    event = _last_event(str(next((tmp_path / "arch-count").glob("*.jsonl"))))
    assert len(event["messages"]) == 7
    assert result["dropped"] == 4
    assert result["history"] == [{"role": "user", "content": "继续"}]
    # 壳按这个数切出来的保留区，与服务端给的 history 逐条对得上
    local = [m for m in original if m["role"] in ("user", "assistant") and not m.get("tool_calls")]
    assert len(local) == 5 and local[result["dropped"] :] == result["history"]


def test_23_归档失败_响应不带压缩结果_工作副本与压缩前逐字节一致(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
):
    def broken(*_a: Any, **_k: Any) -> Any:
        raise OSError("disk full")

    monkeypatch.setattr("tools.dialog_compress.append_archive_event", broken)
    messages = [*_history(), {"role": "user", "content": "继续"}]
    turn = _run_turn(monkeypatch, tmp_path, messages=messages, tool_calls=_compress_call())

    assert _compress_results(turn["stream_metas"]) == []
    assert "dialog_compression" not in turn["sync"]["meta"]
    assert not turn["archive"].exists()
    # 模型第二次看到的工作副本：原有消息逐字节未动，只多了一对被拒的 tool 往返
    before = [json.loads(m) for m in turn["seen_stream"][0]]
    second = [json.loads(m) for m in turn["seen_stream"][1]]
    assert _canonical(second[: len(before)]) == _canonical(before)
    assert second[len(before)]["tool_calls"][0]["function"]["name"] == "compress_dialog"
    assert second[-1]["role"] == "tool"
    assert second[-1]["content"].startswith("未压缩")

    # 直接调用执行器同样视为未压缩
    working = _regress_working()
    original = copy.deepcopy(working)
    ok, stats = apply_model_compression(
        working, _SUMMARY, keep_last_rounds=2, session_key="fail", archive_dir=str(tmp_path / "arch-fail")
    )
    assert ok is False
    assert stats["reason"] == "归档失败"
    assert _canonical(working) == _canonical(original)


def test_24_机械兜底触发过的那一轮_模型压缩成功也不出门(monkeypatch: pytest.MonkeyPatch, tmp_path: Path):
    # 真实链路：预算调小，估算超过兜底线 → 兜底先截断 → 模型再压缩成功
    cfg = dict(CFG, max_tokens=300)
    messages = [
        {"role": "user", "content": "甲" * 200},
        {"role": "assistant", "content": "乙" * 200},
        {"role": "user", "content": "丙" * 200},
        {"role": "assistant", "content": "丁" * 200},
        {"role": "user", "content": "继续"},
    ]
    turn = _run_turn(
        monkeypatch, tmp_path, messages=messages, tool_calls=_compress_call("兜底之后的摘要", 1), context_cfg=cfg
    )

    first_meta = turn["stream_metas"][0]
    assert first_meta["compression"]["compressed"] is True
    assert first_meta["context"]["est_tokens_before"] > first_meta["context"]["budget_limit"]
    # 模型压缩在服务端照常生效：归档写了一行，工作副本被改写
    lines = next(turn["archive"].glob("*.jsonl")).read_text(encoding="utf-8").strip().split("\n")
    assert len(lines) == 2, "流式与同步各压一次"
    assert json.loads(lines[0])["summary"] == "兜底之后的摘要"
    second = [json.loads(m) for m in turn["seen_stream"][1]]
    assert any("兜底之后的摘要" in (m.get("content") or "") for m in second if m["role"] == "system")
    # 但结果不出门
    assert _compress_results(turn["stream_metas"]) == []
    assert "dialog_compression" not in turn["sync"]["meta"]


def test_22b_客户端带回的摘要块_接到系统消息尾部_再次压缩时并入归档(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
):
    # 第一轮：压缩成功，壳拿到结果
    turn = _run_turn(
        monkeypatch, tmp_path, messages=[*_history(), {"role": "user", "content": "继续"}], tool_calls=_compress_call()
    )
    result = _compress_results(turn["stream_metas"])[-1]
    digest = result["digest"]

    # 壳采纳后的本地历史，加上这一轮的回复和下一句
    adopted = [*result["history"], {"role": "assistant", "content": "好"}, {"role": "user", "content": "接着做"}]

    # 第二轮：带回摘要块 → 系统消息 = 人设 + 分隔 + 摘要块
    # （同步入口是 IM 那条路，本批不承接回落摘要，不在此断言）
    turn = _run_turn(monkeypatch, tmp_path, messages=adopted, carried_digest=digest)
    system = json.loads(turn["seen_stream"][0][0])
    assert system["role"] == "system"
    assert system["content"] == _SYSTEM + "\n\n---\n\n" + digest
    assert json.loads(turn["seen_sync"][0][0])["content"] == _SYSTEM

    # 不带回：系统消息原样（不采纳的壳行为与改动前一致）
    turn = _run_turn(monkeypatch, tmp_path, messages=adopted)
    assert json.loads(turn["seen_stream"][0][0])["content"] == _SYSTEM

    # 陪伴轨不接：即使请求里带了
    turn = _run_turn(monkeypatch, tmp_path, messages=adopted, carried_digest=digest, mode="companion")
    assert json.loads(turn["seen_stream"][0][0])["content"] == _SYSTEM

    # 标记不完整的、超长的：忽略，不接
    for junk in (digest.replace(DIGEST_END, ""), "字" * 100_000):
        turn = _run_turn(monkeypatch, tmp_path, messages=adopted, carried_digest=junk)
        assert json.loads(turn["seen_stream"][0][0])["content"] == _SYSTEM

    # 第三轮：带着上一份摘要再压一次 → 上一份随本次事件存档，头部只剩新的一份
    # （取归档的第一行：流式入口那次；同步入口不带回落摘要，是另一行）
    turn = _run_turn(
        monkeypatch,
        tmp_path,
        messages=[*adopted, {"role": "assistant", "content": "好"}, {"role": "user", "content": "再压一次"}],
        carried_digest=digest,
        tool_calls=_compress_call("第二份摘要", 1),
    )
    # 归档目录同一次测试共用：按摘要认行，认「第二份摘要」且带取代声明的那一行（流式那次）
    events = [
        json.loads(line)
        for line in next(turn["archive"].glob("*.jsonl")).read_text(encoding="utf-8").strip().split("\n")
        if line.strip()
    ]
    event = next(e for e in events if e["summary"] == "第二份摘要" and e.get("superseded_digest"))
    assert event["superseded_digest"] == digest
    new_digest = _compress_results(turn["stream_metas"])[-1]["digest"]
    assert "第二份摘要" in new_digest
    assert new_digest != digest
    content = _compress_results(turn["stream_metas"])[-1]["messages"][0]["content"]
    assert content.count(DIGEST_START) == 1
    assert split_digest_block(content)[0] == _SYSTEM


# 提醒窗口非零的端到端：预算调小，估算落在两线之间
_WINDOW_CFG = dict(CFG, max_tokens=300)  # 提醒线 240 · 兜底线 270


def _window_messages() -> list[dict[str, Any]]:
    """连人设共 487 字符 → 估算 243，落在 [240, 270]：兜底不触发，提醒为真。"""
    return [*_dialog([(80, 80)] * 3), {"role": "user", "content": "继续"}]


def test_08b_端到端_同一份超提醒线的输入_开发轨提醒_陪伴轨静默(monkeypatch: pytest.MonkeyPatch, tmp_path: Path):
    messages = _window_messages()
    assert context_usage(messages, _WINDOW_CFG)["near_limit"] is True

    dev = _run_turn(monkeypatch, tmp_path, messages=messages, mode="dev", context_cfg=_WINDOW_CFG)
    system = json.loads(dev["seen_stream"][0][0])["content"]
    # C6 起提醒后面还附单元编号清单；提醒本身逐字不变
    assert system.startswith(_SYSTEM + "\n\n---\n\n" + NEAR_LIMIT_NUDGE)
    assert re.search(r"- 单元 0：", system) and re.search(r"- 单元 \d+：", system)
    assert "compress_dialog" in dev["tools_stream"][0]
    assert dev["stream_metas"][0]["context"]["near_limit"] is True

    companion = _run_turn(monkeypatch, tmp_path, messages=messages, mode="companion", context_cfg=_WINDOW_CFG)
    assert json.loads(companion["seen_stream"][0][0])["content"] == _SYSTEM
    assert "compress_dialog" not in companion["tools_stream"][0]
    assert _compress_results(companion["stream_metas"]) == []


def test_08c_端到端_陪伴轨下模型硬发同名调用_不执行不归档不出门(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
):
    """工具不在陪伴轨的清单里，但模型仍可能硬发同名调用：执行分支要按轨道再挡一次。

    不挡的后果比改动前重：改动前只是本轮即弃的工作副本被压缩，原文都在客户端；
    现在壳会采纳，而陪伴轨的摘要带不回服务端——被压掉的陪伴对话就真的没了。
    """
    messages = [*_history(), {"role": "user", "content": "继续"}]
    companion = _run_turn(
        monkeypatch, tmp_path, messages=messages, tool_calls=_compress_call(), mode="companion"
    )

    # 工作副本只多了这一轮的工具往返：历史一条没少，也没被改写
    first = [json.loads(m) for m in companion["seen_stream"][0]]
    second = [json.loads(m) for m in companion["seen_stream"][1]]
    assert second[: len(first)] == first
    assert len(second) == len(first) + 2
    assert second[-1]["role"] == "tool" and "未压缩" in second[-1]["content"]
    assert not any(MODEL_DIGEST_TITLE in (m.get("content") or "") for m in second)

    # 没归档（两处入口都没写），也没出门
    assert not list(companion["archive"].glob("*.jsonl"))
    assert _compress_results(companion["stream_metas"]) == []
    assert "dialog_compression" not in companion["sync"]["meta"]

    # 同一份输入、同一个调用，开发轨照常压缩
    (tmp_path / "sep").mkdir()  # 让下一次的归档目录换一个名字
    dev = _run_turn(monkeypatch, tmp_path, messages=messages, tool_calls=_compress_call(), mode="dev")
    assert len(_compress_results(dev["stream_metas"])) >= 1
    assert "dialog_compression" in dev["sync"]["meta"]
    lines = next(dev["archive"].glob("*.jsonl")).read_text(encoding="utf-8").strip().split("\n")
    assert len(lines) == 2


def test_18b_提醒块接在回落摘要之后_再次压缩后头部只剩人设提醒与新摘要(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
):
    # 让回落摘要与对话一起把估算顶进提醒窗口（窗口放大到 2400–2700，取中点 2550）。
    # 长摘要得是真的压出来的：等价校验只认归档里那一份，拼长的块会被当伪造挡掉
    first = _run_turn(
        monkeypatch,
        tmp_path,
        messages=[*_history(), {"role": "user", "content": "继续"}],
        tool_calls=_compress_call(_SUMMARY + "补充说明。" * 30),
    )
    digest = _compress_results(first["stream_metas"])[-1]["digest"]
    long_digest = digest
    wide = dict(CFG, max_tokens=3000)
    rest = len(_SYSTEM) + len("\n\n---\n\n") + len(long_digest) + len("继续")
    per_message = (2550 * 2 - rest) // 6
    carried = [*_dialog([(per_message, per_message)] * 3), {"role": "user", "content": "继续"}]
    probe = context_usage(
        attach_carried_digest(
            [{"role": "system", "content": _SYSTEM}, *carried],
            long_digest,
            archive_dir=str(tmp_path / "archive"),
        ),
        wide,
    )
    assert probe["near_limit"] is True and probe["est_tokens"] <= probe["budget_limit"]

    turn = _run_turn(
        monkeypatch,
        tmp_path,
        messages=carried,
        carried_digest=long_digest,
        tool_calls=_compress_call("新摘要", 1),
        context_cfg=wide,
    )
    first_meta = turn["stream_metas"][0]
    assert first_meta["compression"]["compressed"] is False
    assert first_meta["context"]["near_limit"] is True
    system = json.loads(turn["seen_stream"][0][0])["content"]
    assert system.startswith(_SYSTEM + "\n\n---\n\n" + long_digest)
    # C6 起提醒后面附单元编号清单：提醒本身在，清单接在它后面
    assert NEAR_LIMIT_NUDGE in system and re.search(r"- 单元 \d+：", system)

    # 再次压缩：旧摘要并入归档；头部 = 人设 + 提醒 + 新摘要，旧摘要不留、提醒不丢
    # 归档目录同一次测试共用：按取代声明认行（带回落摘要的那一次压缩）
    events = [
        json.loads(line)
        for line in next(turn["archive"].glob("*.jsonl")).read_text(encoding="utf-8").strip().split("\n")
        if line.strip()
    ]
    event = next(e for e in events if e.get("superseded_digest") == long_digest)
    after = _compress_results(turn["stream_metas"])[-1]["messages"][0]["content"]
    _base, new_block = split_digest_block(after)
    assert "新摘要" in new_block and long_digest not in after
    # 头部剩下人设 + 提醒（C6 起带单元清单）+ 新摘要；旧摘要不留、提醒不丢
    assert split_digest_block(after)[0].startswith(_SYSTEM + "\n\n---\n\n" + NEAR_LIMIT_NUDGE)
    assert re.search(r"- 单元 \d+：", split_digest_block(after)[0])


# ---------------------------------------------------------------------------
# C7 · 质量量尺与冻结样本
# ---------------------------------------------------------------------------


def _load_samples() -> list[dict[str, Any]]:
    return [
        json.loads(path.read_text(encoding="utf-8"))
        for path in sorted(_SAMPLES_DIR.glob("*.json"))
    ]


def test_25_量尺口径_数字串与路径怎么切():
    cases = {
        "把 config/worker.yaml 的端口从 8765 改成 9000，超时 30 秒。": ["config/worker.yaml", "8765", "9000", "30"],
        "版本 rich==13.9.4，阈值 0.90，版本 1.2.3。": ["13.9.4", "0.90", "1.2.3"],
        "2026-12-05 09:30 补清单。": ["2026-12-05", "09:30"],
        r"共享 D:\atlas\notes\trip.md。": ["D:\\atlas\\notes\\trip.md"],
        r"绝对 /var/log/atlas/error.log，家目录 ~/notes/a.md，目录 src/memory。": [
            "/var/log/atlas/error.log",
            "~/notes/a.md",
            "src/memory",
        ],
        "是/否、和/或、I/O、A/B 是词不是路径。": [],
        "句末标点：先改 src/parser.py。": ["src/parser.py"],
        "范围 3-5，千分位 131,072。": ["3-5", "131", "072"],
    }
    for text, expected in cases.items():
        assert extract_recall_terms(text) == expected, text

    # 工具调用的参数是 JSON 字符串：先解析再切，转义里的换行不会被当成路径分隔符
    arguments = json.dumps({"path": "src/a.py", "content": "server:\n  port: 9000\n"}, ensure_ascii=False)
    call = {"role": "assistant", "content": "", "tool_calls": [{"id": "c1", "function": {"name": "write_file", "arguments": arguments}}]}
    assert extract_recall_terms(source_text([call])) == ["src/a.py", "9000"]

    # 原文里没有数字与路径时召回记 1.0；有而漏了就是漏
    assert number_path_recall("今天天气不错", "随便写")["recall"] == 1.0
    assert number_path_recall("端口 8765 与 src/a.py", "端口 8765 保持，文件没动。") == {
        "total": 2,
        "hit": 1,
        "missing": ["src/a.py"],
        "recall": 0.5,
    }


def test_25_冻结样本不少于10组_覆盖三类场景_一律虚构():
    samples = _load_samples()
    assert len(samples) >= 10
    counts = Counter(s["scenario"] for s in samples)
    assert set(counts) == {"tool-heavy", "number-path-heavy", "chitchat-with-task"}
    assert min(counts.values()) >= 3
    assert len({s["id"] for s in samples}) == len(samples)
    for sample in samples:
        assert sample["fictional"] is True, sample["id"]
        assert len(sample["messages"]) >= 4 and sample["summary"].strip(), sample["id"]
        text = _canonical(sample)
        # 不像真实数据：没有邮箱、手机号、本机用户目录
        assert "@" not in text and "Users" not in text and "AppData" not in text, sample["id"]
        assert not re.search(r"(?<!\d)1[3-9]\d{9}(?!\d)", text), sample["id"]


@pytest.mark.parametrize("sample", _load_samples(), ids=lambda s: s["id"])
def test_25_冻结样本的数字与路径召回不低于0点95(sample: dict[str, Any]):
    result = number_path_recall(source_text(sample["messages"]), sample["summary"])
    assert passes_recall(result), result["missing"]


def test_25_量尺对已知漏项的样本判得出不合格():
    sample = next(s for s in _load_samples() if s["id"] == "dense-server-config")
    good = number_path_recall(source_text(sample["messages"]), sample["summary"])
    assert passes_recall(good) and good["recall"] == 1.0

    # 漏掉一个路径：9 项里对 8 项，0.889 落在门槛 0.95 之下
    leaky = sample["summary"].replace("/etc/atlas/limits.conf", "限制文件")
    assert leaky != sample["summary"]
    bad = number_path_recall(source_text(sample["messages"]), leaky)
    assert bad["missing"] == ["/etc/atlas/limits.conf"]
    assert bad["recall"] == 8 / 9 < RECALL_THRESHOLD
    assert not passes_recall(bad)

    # 门槛本身：恰好 0.95 算过线（20 项漏 1 项）
    assert passes_recall({"recall": 0.95})


def test_25b_召回按边界认_短数字不被更长的数字算命中_路径里的数字不另算():
    """裸子串会把量尺变软：原文的 8 被摘要的 18 算成命中，漏了关键数字也能过线。"""
    # 数字按整段认
    assert number_path_recall("保留 8 轮，间隔 30 秒", "保留 18 轮，间隔 300 秒") == {
        "total": 2,
        "hit": 0,
        "missing": ["8", "30"],
        "recall": 0.0,
    }
    # 日期里的 12 不被另一个日期里的 12 算命中
    assert number_path_recall("开工 2026-12-05", "约定 2026-12-06 开工")["missing"] == ["2026-12-05"]

    # 路径里的日期、编号已经随路径计入，不再拆成独立的数字项
    assert extract_recall_terms("日志在 /logs/2026-12-05/app.log，保留 3 份") == [
        "/logs/2026-12-05/app.log",
        "3",
    ]
    # 摘要里只出现在路径内的数字，不算原文里独立数字的命中
    assert number_path_recall("日期 2026-12-05", "归档在 /logs/2026-12-05/a.log")["missing"] == ["2026-12-05"]

    # 路径按整段认：多一个后缀就是另一个路径
    assert number_path_recall("改了 src/a.py", "改成了 src/a.py.bak")["missing"] == ["src/a.py"]

    # 冻结样本里真出过一次：原文工具结果里的「命中 1 条」，摘要写成了「失败一次」——其实漏了一项，
    # 旧口径靠 2026-11-18 里的 1 算它命中。摘要已补全；把那一项再去掉，量尺得判得出
    sample = next(s for s in _load_samples() if s["id"] == "tool-heavy-log-search")
    complete = number_path_recall(source_text(sample["messages"]), sample["summary"])
    assert complete["recall"] == 1.0 and "1" not in complete["missing"]
    leaky = sample["summary"].replace("命中 1 条。", "")
    assert leaky != sample["summary"]
    assert not passes_recall(number_path_recall(source_text(sample["messages"]), leaky))
    assert not passes_recall({"recall": 19 / 20 - 1e-9})


# ---------------------------------------------------------------------------
# 27 · 纯本地、零新增外部依赖、机械兜底行为不变
# ---------------------------------------------------------------------------


def _top_level_imports(path: Path) -> set[str]:
    names: set[str] = set()
    for node in ast.walk(ast.parse(path.read_text(encoding="utf-8"))):
        if isinstance(node, ast.Import):
            names.update(alias.name.split(".")[0] for alias in node.names)
        elif isinstance(node, ast.ImportFrom) and node.module and node.level == 0:
            names.add(node.module.split(".")[0])
    return names


def test_27_机械兜底行为不变_基准输出逐项相等():
    # 触发：严格大于兜底线才动手；丢弃 1 轮；system 与兜底摘要块合并；保留最近 2 轮（5 个单元）
    msgs = [
        {"role": "system", "content": "人设"},
        {"role": "user", "content": "旧问题零" * 80},
        {"role": "assistant", "content": "旧回答零" * 80},
        {"role": "user", "content": "旧问题一"},
        _tool_call("c1", "search_log"),
        {"role": "tool", "tool_call_id": "c1", "content": "旧工具结果"},
        {"role": "assistant", "content": "旧回答一"},
        {"role": "user", "content": "新问题"},
        {"role": "assistant", "content": "新回答"},
    ]
    out, info = compress_context(msgs, _WINDOW_CFG)
    assert info.to_dict() == {
        "compressed": True,
        "dropped_turns": 1,
        "est_tokens_before": 365,
        "est_tokens_after": 399,
        "kept_recent": 5,
    }
    assert out[0] == {
        "role": "system",
        "content": (
            "人设\n\n---\n\n## [对话摘要 · 已压缩]\n\n以下是更早对话的压缩摘要，细节以最近几轮为准。\n\n"
            f"- **用户**：{'旧问题零' * 80}\n- **对影**：{'旧回答零' * 80}"
        ),
    }
    assert out[1:] == msgs[3:]

    # 不触发：原列表原样返回，估算前后相等
    quiet = _exact_est(100_000)
    out, info = compress_context(quiet, CFG)
    assert out is quiet
    assert info.to_dict() == {
        "compressed": False,
        "dropped_turns": 0,
        "est_tokens_before": 100_000,
        "est_tokens_after": 100_000,
        "kept_recent": 0,
    }

    # 兜底的触发条件与摘要块标题在源码里逐字未动
    source = inspect.getsource(compress_context)
    for statement in (
        "limit = int(max_tokens * threshold)",
        "if est_before <= limit:",
        "## [对话摘要 · 已压缩]",
        "以下是更早对话的压缩摘要，细节以最近几轮为准。",
    ):
        assert statement in source, statement


def test_27_零新增外部依赖():
    stdlib = set(sys.stdlib_module_names)
    in_repo = {"tools", "server", "tests"}
    for relative in ("tools/compaction_quality.py", "tools/dialog_compress.py"):
        external = _top_level_imports(_REPO_ROOT / relative) - stdlib - in_repo
        assert external == set(), relative

    # 前端执行夹具只加载仓内文件：每个 require 的参数都是相对路径字面量
    harness = (Path(__file__).with_name("fixtures") / "web_adoption_harness.js").read_text(encoding="utf-8")
    required = re.findall(r"require\(([^)]*)\)", harness)
    assert required and all(re.fullmatch(r'"\.\.?/[^"]+"', arg) for arg in required), required


# ---------------------------------------------------------------------------
# C6 · 结构化摘要与范围提名——本批未做，用例先立在这里。
# 每条都限定「因为缺接口而失败」；实现落地后会变成意外通过（strict），提醒把标记摘掉。
# ---------------------------------------------------------------------------

_C6_REASON = "C6 本批未做：结构化摘要与范围提名（见实现 PR 说明）"
_TASK_STATE = {"目标": "把状态感知压缩做完", "硬性约束": "不改兜底模块", "当前状态": "C1、C2 已完成，C6 未做"}


def _c6_working() -> list[dict[str, Any]]:
    """头部之外共 6 个单元：问题零｜回答零｜读文件原子单元｜回答一｜问题二｜回答二。"""
    return [
        {"role": "system", "content": "人设"},
        {"role": "user", "content": "问题零"},
        {"role": "assistant", "content": "回答零"},
        _tool_call("k1", "read_file"),
        {"role": "tool", "tool_call_id": "k1", "content": "文件内容"},
        {"role": "assistant", "content": "回答一"},
        {"role": "user", "content": "问题二"},
        {"role": "assistant", "content": "回答二"},
    ]


def _c6_archive(tmp_path: Path) -> Path:
    return tmp_path / "arch-c6"


def test_11_task_state非空时摘要块含任务状态小节且位于其余摘要之前(tmp_path: Path):
    working = _c6_working()
    ok, _stats = apply_model_compression(
        working,
        _SUMMARY,
        keep_last_rounds=1,
        session_key="c6",
        archive_dir=str(_c6_archive(tmp_path)),
        task_state=_TASK_STATE,
    )
    assert ok is True
    _base, block = split_digest_block(working[0]["content"])
    assert "任务状态" in block
    assert block.index("任务状态") < block.index(_SUMMARY)
    for section in _TASK_STATE:
        assert section in block and _TASK_STATE[section] in block


def test_12_task_state缺任一小节时不压缩不归档(tmp_path: Path):
    original = _c6_working()
    archive_dir = _c6_archive(tmp_path)
    for missing in _TASK_STATE:
        working = _c6_working()
        partial = {key: value for key, value in _TASK_STATE.items() if key != missing}
        ok, stats = apply_model_compression(
            working,
            _SUMMARY,
            keep_last_rounds=1,
            session_key="c6",
            archive_dir=str(archive_dir),
            task_state=partial,
        )
        assert ok is False, missing
        assert missing in str(stats.get("reason")), missing
        assert not list(archive_dir.glob("*.jsonl")), missing
        assert working == original, missing  # 不产出缺项的状态块，工作副本原样


def test_13_done渲染为关键结果一节_排在任务状态之后_为空则不出这一节(tmp_path: Path):
    working = _c6_working()
    ok, _stats = apply_model_compression(
        working,
        _SUMMARY,
        keep_last_rounds=1,
        session_key="c6",
        archive_dir=str(_c6_archive(tmp_path)),
        task_state=_TASK_STATE,
        done="跑通了回归锁",
    )
    assert ok is True
    _base, block = split_digest_block(working[0]["content"])
    assert "已完成子任务的关键结果" in block and "跑通了回归锁" in block
    assert block.index("任务状态") < block.index("已完成子任务的关键结果") < block.index(_SUMMARY)

    working = _c6_working()
    ok, _stats = apply_model_compression(
        working,
        _SUMMARY,
        keep_last_rounds=1,
        session_key="c6",
        archive_dir=str(_c6_archive(tmp_path)),
        task_state=_TASK_STATE,
        done="",
    )
    assert ok is True
    _base, block = split_digest_block(working[0]["content"])
    assert "已完成子任务的关键结果" not in block


def test_14_提醒触发时附单元编号清单_编号与message_units的输出下标一致():
    dialog = _c6_working()[1:]
    text = near_limit_nudge_text(
        chat_mode="dev", usage_meta=context_usage(_exact_est(110_000), CFG), dialog=dialog
    )
    units = message_units(dialog)
    assert "compress_dialog" in text
    lines = [line for line in text.split("\n") if "单元" in line]
    assert len(lines) == len(units)
    label = {"user": "用户", "assistant": "对影", "system": "系统", "tool": "工具"}
    for index, unit in enumerate(units):
        head = unit[0]
        expected = (
            head["tool_calls"][0]["function"]["name"] if head.get("tool_calls") else label[head["role"]]
        )
        assert re.search(rf"(?<!\d){index}(?!\d)", lines[index]) and expected in lines[index]
    # 清单拼进 system 消息，只写角色与工具名：用户/模型的正文一个字都不该搬进来（提示注入面）
    for body in ("问题零", "回答零", "回答一", "问题二", "回答二", "文件内容"):
        assert body not in text, body


def test_15_keep_units落在单元边界_区间外全部归档_区间内原文与顺序不变(tmp_path: Path):
    original = _c6_working()
    working = _c6_working()
    ok, stats = apply_model_compression(
        working,
        _SUMMARY,
        keep_last_rounds=1,
        session_key="c6",
        archive_dir=str(_c6_archive(tmp_path)),
        keep_units=[[3, 5]],
    )
    assert ok is True
    event = _last_event(stats["archive_path"])
    assert event["messages"] == original[1:5]  # 单元 0–2
    assert working[1:] == original[5:]  # 单元 3–5


def test_16_keep_units给多段不相邻区间_各段内原文与顺序不变_段外全部归档(tmp_path: Path):
    original = _c6_working()
    working = _c6_working()
    ok, stats = apply_model_compression(
        working,
        _SUMMARY,
        keep_last_rounds=1,
        session_key="c6",
        archive_dir=str(_c6_archive(tmp_path)),
        keep_units=[[0, 1], [3, 5]],
    )
    assert ok is True
    event = _last_event(stats["archive_path"])
    assert event["messages"] == original[3:5]  # 只有读文件原子单元，整体归档
    assert working[1:] == [original[1], original[2], *original[5:8]]


def test_17_keep_units不合法时不压缩不归档并说明(tmp_path: Path):
    original = _c6_working()
    archive_dir = _c6_archive(tmp_path)
    bad_inputs = {
        "下标不是整数": [[2.5, 3]],
        "越界（负）": [[-1, 2]],
        "越界（超出）": [[0, 6]],
        "下标颠倒": [[4, 3]],
        "重叠": [[0, 2], [2, 4]],
        "乱序": [[3, 5], [0, 1]],
        "相邻": [[0, 1], [2, 3]],
        "形态不对": [0, 2],
    }
    for name, keep_units in bad_inputs.items():
        working = _c6_working()
        ok, stats = apply_model_compression(
            working,
            _SUMMARY,
            keep_last_rounds=1,
            session_key="c6",
            archive_dir=str(archive_dir),
            keep_units=keep_units,
        )
        assert ok is False, name
        assert stats.get("reason"), name
        assert not list(archive_dir.glob("*.jsonl")), name
        assert working == original, name
