"""逐字日志写入 data/logs/。"""

from __future__ import annotations

from datetime import date, datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
LOGS = ROOT / "data" / "logs"
ROOM_LOGS = LOGS

ROLE_LABEL = {"user": "用户", "assistant": "对影", "system": "系统", "agent": "Agent"}


def append_daily_log(role: str, content: str, *, room: str | None = None) -> Path:
    LOGS.mkdir(parents=True, exist_ok=True)
    day = date.today().isoformat()
    if room:
        log_path = LOGS / f"room_{room}_{day}.md"
    else:
        log_path = LOGS / f"{day}.md"
    stamp = datetime.now().strftime("%H:%M:%S")
    label = ROLE_LABEL.get(role, role)
    with log_path.open("a", encoding="utf-8") as f:
        f.write(f"\n## {stamp} · {label}\n\n{content.strip()}\n")
    return log_path
