"""代理登记。数据落在各自目录里，不能互相读。"""

from __future__ import annotations

from dataclasses import dataclass

from safety.sandbox import agent_dir


@dataclass
class AgentRecord:
    agent_id: str
    role: str
    avatar: str = ""


class Registry:
    def __init__(self) -> None:
        self._items: dict[str, AgentRecord] = {}

    def get_or_create(self, agent_id: str, *, role: str, avatar: str = "") -> AgentRecord:
        record = self._items.get(agent_id)
        if record is None:
            agent_dir(agent_id)
            record = AgentRecord(agent_id, role, avatar)
            self._items[agent_id] = record
        return record


REGISTRY = Registry()
