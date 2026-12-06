"""维护任务。默认没有任务；只跑配置里列出的命令，且调用方必须已确认。"""

from __future__ import annotations

import asyncio
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parent.parent


def _tasks() -> list[dict]:
    for name in ("config.yaml", "config.example.yaml"):
        path = ROOT / name
        if not path.is_file():
            continue
        data = yaml.safe_load(path.read_text(encoding="utf-8")) or {}
        tools = data.get("tools") or {}
        if not tools.get("toolbox_enabled", False):
            return []
        return list(tools.get("tasks") or [])
    return []


def list_tasks() -> list[dict]:
    return [task for task in _tasks() if isinstance(task, dict) and task.get("id")]


async def run_task(task_id: str) -> dict:
    tasks = {task["id"]: task for task in list_tasks()}
    task = tasks.get(task_id)
    if not task:
        return {"ok": False, "error": f"未知任务 {task_id}"}
    argv = task.get("argv") or []
    if not isinstance(argv, list) or not argv:
        return {"ok": False, "error": "任务没有 argv"}
    proc = await asyncio.create_subprocess_exec(
        *[str(part) for part in argv],
        cwd=str(ROOT),
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.STDOUT,
    )
    out, _ = await proc.communicate()
    text = out.decode("utf-8", errors="replace")[:4000]
    return {"ok": proc.returncode == 0, "output": text, "error": "" if proc.returncode == 0 else text}
