"""主控 Agent 任务分发。"""

from __future__ import annotations

from typing import Any

from agents.agent import REGISTRY
from agents.bus import BUS


def dispatch_task(
    instruction: str,
    *,
    from_agent: str = "agent_main",
    to_agent: str = "agent_searcher",
    context: dict[str, Any] | None = None,
) -> dict[str, Any]:
    REGISTRY.get_or_create(from_agent, role="主控")
    REGISTRY.get_or_create(to_agent, role="执行")
    msg = BUS.send(
        from_agent,
        to_agent,
        "task",
        {"instruction": instruction, "context": context or {}},
    )
    return {"ok": True, "message_id": msg.id, "to": to_agent}


def debate_round(
    content: str,
    *,
    producer: str = "agent_main",
    reviewer: str = "agent_reviewer",
) -> list[dict[str, Any]]:
    REGISTRY.get_or_create(producer, role="产出")
    REGISTRY.get_or_create(reviewer, role="审核", avatar="🔍")
    out: list[dict[str, Any]] = []
    m1 = BUS.send(producer, reviewer, "result", {"content": content})
    out.append({"step": "produce", "id": m1.id})
    m2 = BUS.send(reviewer, producer, "question", {"review": "请根据评审修改"})
    out.append({"step": "review", "id": m2.id})
    return out


def collaborate(subtasks: list[str], *, main: str = "agent_main") -> list[str]:
    ids: list[str] = []
    workers = ["agent_searcher", "agent_writer"]
    for i, task in enumerate(subtasks):
        worker = workers[i % len(workers)]
        msg = BUS.send(main, worker, "task", {"instruction": task})
        ids.append(msg.id)
    return ids
