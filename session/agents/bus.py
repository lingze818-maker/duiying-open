"""内存消息总线。不访问外网。"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any
from uuid import uuid4


@dataclass
class Message:
    id: str
    sender: str
    recipient: str
    kind: str
    payload: dict[str, Any] = field(default_factory=dict)


class Bus:
    def __init__(self) -> None:
        self.messages: list[Message] = []

    def send(self, sender: str, recipient: str, kind: str, payload: dict[str, Any]) -> Message:
        message = Message(uuid4().hex[:12], sender, recipient, kind, payload)
        self.messages.append(message)
        return message


BUS = Bus()
