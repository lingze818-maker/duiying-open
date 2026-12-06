"""IM 私聊单轮：读会话 → chat_pipeline → 写回会话。"""

from __future__ import annotations

import logging
from typing import Any

from tools.chat_pipeline import run_chat_turn
from tools.im import session_store

log = logging.getLogger("duiying.im")


async def handle_im_private(
    *,
    channel: str,
    peer_id: str,
    text: str,
    max_history_messages: int,
) -> dict[str, Any]:
    user_text = (text or "").strip()
    if not user_text:
        raise ValueError("text 不能为空")

    key = session_store.session_key(channel, peer_id)
    history = session_store.load_messages(key)
    messages = [*history, {"role": "user", "content": user_text}]

    log.info("[IM·%s] peer=%s · 上文 %d 条", channel, peer_id, len(history))
    result = await run_chat_turn(messages, session_key=key)
    reply = (result.get("reply") or "").strip()
    if not reply:
        reply = "（对影这边没生成出回复，稍后再试？）"

    session_store.append_turn(
        key,
        channel=channel,
        peer_id=peer_id,
        user_text=user_text,
        assistant_text=reply,
        max_messages=max_history_messages,
    )
    return {"reply": reply, "meta": result.get("meta") or {}}
