"""接通验收：会话层能不能调到本仓库根目录的检索引擎。

不需要模型 Key，也不需要起服务；只用仓库自带的虚构示例语料跑一次真实检索。
在 session/ 下执行：

    python scripts/check_engine.py

全部通过打印 PASS、退出码 0；任何一条不满足打印 FAIL、退出码 1。
"""

from __future__ import annotations

import shutil
import sys
from pathlib import Path

SESSION_DIR = Path(__file__).resolve().parents[1]
REPO_ROOT = SESSION_DIR.parent
if str(SESSION_DIR) not in sys.path:
    sys.path.insert(0, str(SESSION_DIR))

from tools.open_surface import ENGINE_SURFACE, prefetch_open_surface, resolve_surface_script  # noqa: E402

CORPUS = REPO_ROOT / "examples" / "partner-xiaolin"
EXPECTED_IN_BLOCK = "会议纪要"


def fail(message: str) -> int:
    print(f"FAIL {message}")
    return 1


def main() -> int:
    # 1) 解析到的脚本必须是仓库根目录那一份
    script = resolve_surface_script({"script": ""})
    if script != ENGINE_SURFACE:
        return fail(f"引擎不是仓库根目录的那份：{script} != {ENGINE_SURFACE}")
    if not script.is_file():
        return fail(f"引擎脚本不存在：{script}")
    print(f"OK   引擎 = {script.relative_to(REPO_ROOT).as_posix()}")

    # 2) session/ 里不能再放一份引擎
    if (SESSION_DIR / "engine" / "surface.mjs").exists():
        return fail("session/ 里出现了第二份引擎：engine/surface.mjs")
    print("OK   session/ 里没有第二份引擎")

    # 3) 拿示例语料真跑一次检索
    if not CORPUS.is_dir():
        return fail(f"示例语料不存在：{CORPUS.relative_to(REPO_ROOT).as_posix()}")
    node = shutil.which("node")
    if not node:
        return fail("找不到 node（需要 Node 18+ 才能调用本仓引擎）")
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
    if not traces or not traces[0].ok:
        reason = traces[0].summary if traces else "没有调用记录"
        return fail(f"调用引擎失败：{reason}")
    if not block or EXPECTED_IN_BLOCK not in block:
        return fail("引擎返回为空，或没有命中示例语料里的会议纪要")
    print(f"OK   检索命中：{traces[0].summary}")

    print("PASS 会话层 → 本仓引擎接通")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
