"""Agent 数据目录隔离。"""

from __future__ import annotations

from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
AGENTS_ROOT = ROOT / "data" / "agents"


def agent_dir(agent_id: str) -> Path:
    safe = "".join(c if c.isalnum() or c in "-_" else "_" for c in agent_id)
    path = AGENTS_ROOT / safe
    path.mkdir(parents=True, exist_ok=True)
    (path / "sessions").mkdir(exist_ok=True)
    return path


def agent_memory_path(agent_id: str) -> Path:
    return agent_dir(agent_id) / "memory.json"


def agent_session_path(agent_id: str, session_id: str) -> Path:
    safe_sess = "".join(c if c.isalnum() or c in "-_" else "_" for c in session_id)
    return agent_dir(agent_id) / "sessions" / f"{safe_sess}.json"


def assert_agent_access(caller_id: str, target_id: str) -> None:
    if caller_id != target_id:
        raise PermissionError(f"Agent {caller_id} 不能访问 {target_id} 的数据")
