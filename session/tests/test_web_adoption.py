"""网页端采纳压缩结果（规格 C2 的壳，static/app.js）。

前端是单文件、没有构建与测试框架。采纳的核心计算写成不碰 DOM 与存储的纯函数，放在
app.js 最前面，由 app.js 自己在 node 环境下交出来；这里经 tests/fixtures/web_adoption_harness.js
用 node 执行，不新增任何依赖。接线部分（请求体、元信息处理、清空对话、渲染）用源码断言
锁住，另跑一次语法检查。
"""

from __future__ import annotations

import json
import re
import shutil
import subprocess
from pathlib import Path
from typing import Any

import pytest

from tools.dialog_compress import MODEL_DIGEST_TITLE, render_digest_block

_ROOT = Path(__file__).resolve().parents[1]
_APP_JS = _ROOT / "static" / "app.js"
_HARNESS = Path(__file__).with_name("fixtures") / "web_adoption_harness.js"
_NODE = shutil.which("node")

pytestmark = pytest.mark.skipif(_NODE is None, reason="需要 node 才能执行前端的纯函数段")

_SUMMARY = "决策甲已定；未完成：补测试。\n\n约束：路径 data/src/a.py 不改名。"
_RESULT = {
    "dropped": 4,
    "history": [
        {"role": "user", "content": "问题2"},
        {"role": "assistant", "content": "回答2"},
        {"role": "user", "content": "继续"},
    ],
    "digest": "<!-- duiying-digest:start -->\n<!-- duiying-digest:end -->",
    "archive": {"date": "2026-12-05", "at": "2026-12-05T16:00:00", "session": "web-x", "event_id": "abc"},
}


def _local() -> list[dict[str, Any]]:
    """本地的历史形态：带元数据的 assistant、夹在中间的 host 行。"""
    return [
        {"role": "user", "content": "问题0"},
        {"role": "assistant", "content": "回答0", "reasoning": "想了想0", "tools": [{"name": "search_log"}]},
        {"role": "host", "content": "系统插了一句", "deliveryKey": "note-1"},
        {"role": "user", "content": "问题1"},
        {"role": "assistant", "content": "回答1"},
        {"role": "user", "content": "问题2"},
        {"role": "assistant", "content": "回答2", "reasoning": "想了想2"},
        {"role": "host", "content": "系统又插了一句", "noteId": "7"},
        {"role": "user", "content": "继续"},
    ]


def _run(cases: list[dict[str, Any]]) -> list[dict[str, Any]]:
    proc = subprocess.run(
        [_NODE, str(_HARNESS)],
        input=json.dumps({"cases": cases}, ensure_ascii=False),
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=60,
    )
    assert proc.returncode == 0, proc.stderr
    return json.loads(proc.stdout)["results"]


def _adopt(name: str, local: list[dict[str, Any]], result: Any) -> dict[str, Any]:
    return _run([{"name": name, "call": "adopt", "local": local, "result": result}])[0]


def test_采纳_按条数对位_保留区的元数据与host行都不丢():
    out = _adopt("adopt", _local(), _RESULT)
    assert out["plan"] == {"firstKeptIndex": 5, "dropped": 4, "headHosts": [{"role": "host", "content": "系统插了一句", "deliveryKey": "note-1"}]}
    assert out["sameArray"] is True
    assert out["local"] == [
        {"role": "host", "content": "系统插了一句", "deliveryKey": "note-1"},  # 摘要之前的 host 行留在最前面
        {"role": "user", "content": "问题2"},
        {"role": "assistant", "content": "回答2", "reasoning": "想了想2"},
        {"role": "host", "content": "系统又插了一句", "noteId": "7"},
        {"role": "user", "content": "继续"},
    ]


def test_没有host行时_前dropped条换成摘要_其余原样():
    local = [
        {"role": "user", "content": "问题0"},
        {"role": "assistant", "content": "回答0"},
        {"role": "user", "content": "问题1"},
        {"role": "assistant", "content": "回答1"},
        {"role": "user", "content": "继续"},
    ]
    result = {"dropped": 2, "history": [{"role": "user", "content": "问题1"}, {"role": "assistant", "content": "回答1"}, {"role": "user", "content": "继续"}]}
    out = _adopt("adopt", local, result)
    assert out["local"] == local[2:]
    assert out["plan"]["headHosts"] == []


def test_对不上号就不采纳_本地历史逐条不变():
    original = _local()

    def variant(**changes: Any) -> dict[str, Any]:
        return {**_RESULT, **changes}

    mismatched_history = [*_RESULT["history"]]
    mismatched_history[1] = {"role": "assistant", "content": "回答2 改过"}
    cases = [
        ("保留区内容不同", variant(history=mismatched_history)),
        ("保留区角色不同", variant(history=[{"role": "user", "content": "问题2"}, {"role": "user", "content": "回答2"}, _RESULT["history"][2]])),
        ("保留区少一条", variant(history=_RESULT["history"][:2])),
        ("dropped 越界", variant(dropped=7)),
        ("dropped 为负", variant(dropped=-1)),
        ("保留区为空", variant(history=[])),
        ("dropped 缺失", {k: v for k, v in _RESULT.items() if k != "dropped"}),
        ("结果为空", None),
        ("history 不是数组", variant(history="问题2")),
    ]
    outs = _run([{"name": name, "call": "adopt", "local": _local(), "result": result} for name, result in cases])
    assert [o["name"] for o in outs] == [name for name, _ in cases]
    for out in outs:
        assert out["plan"] is None, out["name"]
        assert out["local"] == original, out["name"]
        assert out["sameArray"] is True, out["name"]


def test_摘要块转成人看的样子_正文就是模型写的摘要():
    ref = {"date": "2026-12-05", "at": "2026-12-05T16:00:00", "session": "web-x", "event_id": "abc123def456"}
    block = render_digest_block(_SUMMARY, ref)
    assert MODEL_DIGEST_TITLE in block

    out = _run([{"name": "view", "call": "view", "digest": block}])[0]
    view = out["view"]
    assert view["body"] == _SUMMARY  # 多段摘要原样，标记、标题、说明都不给人看
    assert view["ref"] == "2026-12-05 · 事件 2026-12-05T16:00:00 · 会话 web-x · 编号 abc123def456"

    broken = [
        block.replace("<!-- duiying-digest:end -->", ""),
        block.replace("<!-- duiying-digest:start -->", ""),
        "",
        "不是摘要块",
    ]
    outs = _run([{"name": str(i), "call": "view", "digest": d} for i, d in enumerate(broken)])
    assert [o["view"] for o in outs] == [None] * len(broken)


def test_压缩结果只认开发轨的_同一份只采纳一次_新的一份再采纳():
    """陪伴轨不做有损压缩。服务端按轨道挡在先，这里是壳这一侧的第二道闸。

    去重按归档编号认，不是一次性的开关：同一轮里再压成功一次，新的一份要再采纳——
    否则壳带回的是被取代的旧摘要。编号缺失时退回「只采纳一次」。
    """
    first = {**_RESULT, "archive": {**_RESULT["archive"], "event_id": "aaa"}, "dropped": 10}
    second = {**_RESULT, "archive": {**_RESULT["archive"], "event_id": "bbb"}, "dropped": 2}
    no_id = {k: v for k, v in _RESULT.items() if k != "archive"}
    cases = [
        ("开发轨 · 第一份", "dev", {"dialog_compression": first}, False, "aaa"),
        ("同一份又出现", "dev", {"dialog_compression": first}, "aaa", None),
        ("开发轨 · 第二份（新的编号）", "dev", {"dialog_compression": second}, "aaa", "bbb"),
        ("第二份又出现", "dev", {"dialog_compression": second}, "bbb", None),
        ("陪伴轨 · 带了结果", "companion", {"dialog_compression": first}, False, None),
        ("开发轨 · 没带", "dev", {"context_usage": {}}, False, None),
        ("开发轨 · 结果为空", "dev", {"dialog_compression": None}, False, None),
        ("元信息缺失", "dev", None, False, None),
        ("没有编号的 · 第一次", "dev", {"dialog_compression": no_id}, False, ""),
        ("没有编号的 · 再出现", "dev", {"dialog_compression": no_id}, None, None),
    ]
    outs = _run(
        [
            {"name": name, "call": "adoptable", "mode": mode, "meta": meta, "adoptedId": adopted}
            for name, mode, meta, adopted, _ in cases
        ]
    )
    assert [o["name"] for o in outs] == [name for name, *_ in cases]
    assert [o["next"]["id"] if o["next"] else None for o in outs] == [
        expected or None for *_, expected in cases
    ]
    for out in outs:  # 交出去的就是元信息里那一份，没有拷贝
        if out["next"]:
            assert out["sameResult"] is True, out["name"]


def test_前端脚本语法正确():
    proc = subprocess.run([_NODE, "--check", str(_APP_JS)], capture_output=True, text=True, encoding="utf-8")
    assert proc.returncode == 0, proc.stderr


def test_接线_请求带回落摘要_收到压缩结果就采纳_换会话即清_渲染有提示():
    source = _APP_JS.read_text(encoding="utf-8")

    # 请求体：只在开发轨带回落摘要
    payload = re.search(r"function chatPayload\(.*?\n  \}", source, re.S)
    assert payload, "找不到 chatPayload"
    assert re.search(r'carried_digest:\s*chatMode === "dev" && carriedDigest \? carriedDigest\.digest : ""', payload.group(0))

    # 元信息里出现压缩结果 → 交给采纳。去重按归档编号认（adoptedId），不是一次性的开关：
    # 同一轮里再压成功一次，新的一份要再采纳，否则带回的是被取代的旧摘要。只认开发轨的，
    # 轨取请求体里写的那一个（响应还没回来就切了轨，也不该改变这一笔该不该采纳）。
    handle_meta = re.search(r"function handleMeta\(json\) \{.*?\n        \}", source, re.S)
    assert handle_meta, "找不到 handleMeta"
    assert re.search(
        r"var next = compressionToAdopt\(payload\.mode, json\.duiying_meta, adoptedId\);\s*"
        r"if \(next\) \{\s*adoptedId = next\.id;\s*adoptDialogCompression\(next\.result, bubble\);",
        handle_meta.group(0),
    )

    # 请求体只算一次：发出去的那一份，也是判断该不该采纳时读的那一份
    assert len(re.findall(r"chatPayload\(", source)) == 2, "chatPayload 的定义之外只该有一处调用"
    assert re.search(
        r"var payload = chatPayload\(strictGuard, sidecarRetry\);\s*var fetchOpts = \{.*?body: JSON\.stringify\(payload\),",
        source,
        re.S,
    )

    # 换会话（清空对话）→ 摘要一起清
    rotate = re.search(r"function rotateDialogSessionKey\(\) \{.*?\n  \}", source, re.S)
    assert rotate, "找不到 rotateDialogSessionKey"
    assert "clearCarriedDigest();" in rotate.group(0)

    # 采纳前先把摘要存住，存不上就不动历史
    adopt = re.search(r"function adoptDialogCompression\(.*?\n  \}", source, re.S)
    assert adopt, "找不到 adoptDialogCompression"
    body = adopt.group(0)
    assert body.index("storeCarriedDigest(next)") < body.index("applyAdoption(messages, plan)")
    # 条数累加：只记最后一次会让「更早的 N 条」越报越小（长会话会压很多次）
    assert re.search(
        r"dropped:\s*\(\(carriedDigest && carriedDigest\.dropped\) \|\| 0\) \+ plan\.dropped", body
    )

    # 「已压缩为摘要」提示行：工具块每收到一次元信息就整块重绘，这一行按气泡状态补回去。
    # 端到端抓到过：只在采纳时画一次，会被同一次事件里的重绘清掉。
    # 同一轮里再压一次，条数累加，文字跟着更新。
    line = re.search(r"function showCompactionLine\(bubble\) \{.*?\n  \}", source, re.S)
    assert line, "找不到 showCompactionLine"
    assert re.search(
        r"bubble\._compactionDropped = \(bubble\._compactionDropped \|\| 0\) \+ plan\.dropped;", adopt.group(0)
    )
    assert "showCompactionLine(bubble)" in adopt.group(0)
    assert 'querySelector(".compaction-line")' in line.group(0)  # 有则更新文字，不重复加行
    assert line.group(0).index('querySelector(".compaction-line")') < line.group(0).index("textContent =")
    assert re.search(
        r"fillToolBlock\(bubble\.toolBlock, bubble\.toolBody, toolTraces, retrievalMeta\);\s*showCompactionLine\(bubble\);",
        handle_meta.group(0),
    )

    # 渲染时给一条可点开的摘要提示
    render = re.search(r"function render\(\) \{.*?\n  \}", source, re.S)
    assert render, "找不到 render"
    assert "appendDigestNotice();" in render.group(0)
