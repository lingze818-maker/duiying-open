"""QQ 渠道占位。默认不启动，也不内置账号。"""

from __future__ import annotations

import os
from typing import Any


def start_qq_private_bot(cfg: dict[str, Any], im_cfg: dict[str, Any]) -> None:
    del im_cfg
    if not cfg.get("enabled"):
        return
    if not os.getenv("QQ_APP_ID", "").strip() or not os.getenv("QQ_APP_SECRET", "").strip():
        raise RuntimeError("QQ 渠道已打开，但未设置 QQ_APP_ID 与 QQ_APP_SECRET。")
    raise RuntimeError("公开会话层不附带 QQ SDK。请调用 tools.im.handler.handle_im_private。")
