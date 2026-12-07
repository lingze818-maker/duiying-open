"""只从环境变量读密钥，不把密钥写进仓库或本机文件。"""

from __future__ import annotations

import os


def load_api_key(*, env_name: str = "DEEPSEEK_API_KEY") -> str:
    return os.getenv(env_name, "").strip()


def save_api_key(key: str, *, env_name: str = "DEEPSEEK_API_KEY") -> None:
    del key, env_name
    raise RuntimeError("公开会话层不把密钥写到磁盘。请只放在环境变量里。")
