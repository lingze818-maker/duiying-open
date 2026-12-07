"""IM 私聊会话：按 channel:peer_id 持久化，与浏览器 localStorage 分离。"""

from __future__ import annotations

import json
import re
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[2]
SESSION_DIR = ROOT / "data" / "im" / "sessions"

_SAFE_KEY = re.compile(r"[^a-zA-Z0-9._-]+")


def session_key(channel: str, peer_id: str) -> str:
    return f"{channel.strip()}:{peer_id.strip()}"


def _file_for(key: str) -> Path:
    safe = _SAFE_KEY.sub("_", key.replace(":", "__"))
    return SESSION_DIR / f"{safe}.json"


def load_messages(key: str) -> list[dict[str, str]]:
    path = _file_for(key)
    if not path.is_file():
        return []
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (json.JSONDecodeError, OSError):
        return []
    msgs = data.get("messages") or []
    out: list[dict[str, str]] = []
    for m in msgs:
        role = str(m.get("role") or "").strip()
        content = str(m.get("content") or "")
        if role in ("user", "assistant") and content.strip():
            out.append({"role": role, "content": content})
    return out


def trim_messages(messages: list[dict[str, str]], max_messages: int) -> list[dict[str, str]]:
    cap = max(2, int(max_messages))
    if len(messages) <= cap:
        return messages
    return messages[-cap:]


def append_turn(
    key: str,
    *,
    channel: str,
    peer_id: str,
    user_text: str,
    assistant_text: str,
    max_messages: int,
) -> list[dict[str, str]]:
    SESSION_DIR.mkdir(parents=True, exist_ok=True)
    messages = load_messages(key)
    messages.append({"role": "user", "content": user_text.strip()})
    messages.append({"role": "assistant", "content": assistant_text.strip()})
    messages = trim_messages(messages, max_messages)
    payload: dict[str, Any] = {
        "session_key": key,
        "channel": channel,
        "peer_id": peer_id,
        "updated_at": datetime.now(timezone.utc).isoformat(),
        "messages": messages,
    }
    _file_for(key).write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    return messages


def clear_session(key: str) -> bool:
    path = _file_for(key)
    if path.is_file():
        path.unlink()
        return True
    return False
