from tools.context_compress import compress_context, context_usage, estimate_tokens


def test_no_compress_under_threshold():
    msgs = [{"role": "user", "content": "你好"}]
    out, info = compress_context(msgs, {"max_tokens": 1000, "compress_threshold": 0.85, "keep_recent": 2})
    assert out == msgs
    assert not info.compressed


def test_compress_drops_old_keeps_recent():
    dialog = [{"role": "user", "content": "旧" * 500}, {"role": "assistant", "content": "回" * 500}]
    dialog += [{"role": "user", "content": "新1"}, {"role": "assistant", "content": "答1"}]
    dialog += [{"role": "user", "content": "新2"}, {"role": "assistant", "content": "答2"}]
    system = [{"role": "system", "content": "preamble"}]
    msgs = system + dialog
    cfg = {"max_tokens": 800, "compress_threshold": 0.5, "keep_recent": 2, "chars_per_token": 2}
    out, info = compress_context(msgs, cfg)
    assert info.compressed
    assert info.dropped_turns == 1
    assert out[0]["role"] == "system"
    assert "对话摘要" in out[0]["content"]
    assert "preamble" in out[0]["content"]
    assert out[-2]["content"] == "新2"
    assert out[-1]["content"] == "答2"


def test_tool_pair_kept_with_round():
    dialog = [
        {"role": "user", "content": "早期"},
        {"role": "assistant", "content": "早期回"},
        {"role": "user", "content": "查记忆"},
        {
            "role": "assistant",
            "content": "",
            "tool_calls": [{"id": "1", "function": {"name": "search_memory", "arguments": "{}"}}],
        },
        {"role": "tool", "tool_call_id": "1", "content": "结果"},
        {"role": "assistant", "content": "找到了"},
    ]
    filler = [{"role": "user", "content": "z" * 5000}, {"role": "assistant", "content": "z" * 5000}] * 2
    msgs = [{"role": "system", "content": "id"}] + filler + dialog
    cfg = {"max_tokens": 5000, "compress_threshold": 0.5, "keep_recent": 1, "chars_per_token": 2}
    out, info = compress_context(msgs, cfg)
    assert info.compressed
    roles = [m["role"] for m in out if m["role"] != "system"]
    assert roles.count("tool") == 1
    assert out[-1]["content"] == "找到了"


def test_estimate_tokens():
    assert estimate_tokens([{"role": "user", "content": "abcd"}], chars_per_token=2) == 2


def test_context_usage():
    msgs = [{"role": "user", "content": "x" * 1000}]
    cfg = {"max_tokens": 500000, "compress_threshold": 0.9, "model_max_tokens": 1000000, "chars_per_token": 2}
    u = context_usage(msgs, cfg)
    assert u["est_tokens"] == 500
    assert u["budget_tokens"] == 500000
    assert u["budget_limit"] == 450000
    assert u["model_max_tokens"] == 1000000
    assert not u["near_limit"]
