"""模型驱动的对话压缩 —— compress_dialog 工具的执行器与归档。

设计源自 billion-context 的哲学，去掉了它的 MITM 代理形态，改为对影原生的
tool_calls 工具：由模型自己决定何时压缩、压缩什么，写成高保真摘要；
对影只负责三件事——归档原文（append-only，可恢复）、替换工作副本、保留最近几轮。

与 tools/context_compress.py 的关系：
  - 那是**机械兜底**：真超窗了模型还没压缩，才用固定策略截断（保留最近 N 轮+模板摘要）。
  - 这是**模型驱动**：摘要由模型书写，保留决策/路径/承诺等关键细节，质量更高；
    触发时机由模型判断（配合 near_limit 时的系统提醒）。
  - 两者共存：先给模型机会，超窗兜底仍归 context_compress。

边界：陪伴/情绪对话不主动触发。agent_loop 只在 dev 轨把 compress_dialog
加进本轮工具清单；companion 模式看不到它，硬发同名调用也不执行
（``compress_dialog_off_track``）。nudge 只在 dev 轨且
usage_meta.near_limit 时写进系统消息，模型自己决定压不压缩。
context_compress 仍是真超窗时的机械兜底，两条路径并存。

会话：同一天的压缩追加进同一个 ``{YYYY-MM-DD}.jsonl``，靠事件里的 ``session``
字段区分。调用方必须传入稳定的 session_key（例如 IM 的 ``channel:peer``，
或客户端持久化的对话 id）。空字符串和 ``default`` 会拒绝本次压缩，
避免不同会话写进同一个默认桶。

跨轮生效（规格 C2–C5）：压缩结果随响应回到壳，由壳决定是否采纳。服务端不持有
会话状态——壳采纳后把摘要块（``digest``）在下一次请求里用 ``carried_digest``
带回来，``attach_carried_digest`` 把它接回系统消息尾部，也就是压缩时它所在的位置。
再次压缩时上一份摘要块并入本次压缩范围，随本次归档事件存档，由新摘要取代：
头部任何时刻至多一份摘要块。只有模型压缩会写归档事件，机械兜底不归档。
"""

from __future__ import annotations

import copy
import json
import logging
import re
import uuid
from datetime import datetime
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[1]
ARCHIVE_DIR = "data/logs/dialog-archive"
COMPRESS_DIALOG_TOOL = "compress_dialog"
NEAR_LIMIT_NUDGE = (
    "## [上下文将满]\n\n"
    "用量已接近预算上限。若你判断更早的对话可以收束，请调用 compress_dialog，"
    "自己写一份高保真摘要（关键决策与理由、文件路径、承诺事项、未完成任务）。"
    "这不是强制；陪伴或情绪内容不要压缩。"
    "不调用就继续当前对话。真超窗时仍由 context_compress 机械截断兜底。"
)

log = logging.getLogger("duiying.compaction")

# 模型压缩的摘要块。标题与机械兜底的「对话摘要 · 已压缩」区分开；起止标记用来在再次
# 压缩时把上一份整块取下。兜底那边的标题与源码不在这里，也不动。
DIGEST_START = "<!-- duiying-digest:start -->"
DIGEST_END = "<!-- duiying-digest:end -->"
MODEL_DIGEST_TITLE = "## [对话摘要 · 模型压缩]"
MODEL_DIGEST_LEDE = (
    "以下是更早对话的摘要（由模型压缩，原文已归档，可要求恢复）。"
    "摘要应包含关键决策与理由、文件路径、承诺事项、未完成任务。"
    "本摘要取代此前各份摘要与更早的对话；冲突时以本份为准。"
)
# C6：任务状态与已完成关键结果的小节标题。出现在摘要块里就按节认——三处编号同一套。
TASK_STATE_TITLE = "## [任务状态]"
DONE_TITLE = "## [已完成子任务的关键结果]"
TASK_STATE_SECTIONS = ("目标", "硬性约束", "当前状态")
_BLOCK_SEP = "\n\n---\n\n"
# 壳带回来的摘要块上限。一份摘要远用不到这么大；超出按异常输入丢弃，不让它无限长下去。
MAX_CARRIED_DIGEST_CHARS = 60_000


def resolve_archive_dir() -> str:
    """相对归档目录按仓库根解析，不跟着进程的当前工作目录走。"""
    path = Path(ARCHIVE_DIR)
    if not path.is_absolute():
        path = ROOT / path
    return str(path)


def compress_dialog_tool_spec() -> dict[str, Any]:
    return {
        "type": "function",
        "function": {
            "name": COMPRESS_DIALOG_TOOL,
            "description": (
                "用你撰写的高保真摘要替换更早的对话，只保留最近几轮原文。"
                "旧内容会按当前会话归档，可以要求恢复。"
                "摘要要写清关键决策与理由、文件路径、承诺事项、未完成任务。"
                "摘要为空或轮数不够时不会压缩。"
                "task_state 三个小节必填且都要有内容；done 为空则不写那一节；"
                "keep_units 的闭区间必须落在单元边界上，升序、互不重叠、互不相邻（相邻请并成一段）。"
            ),
            "parameters": {
                "type": "object",
                "properties": {
                    "summary": {"type": "string", "description": "高保真摘要"},
                    "keep_last_rounds": {
                        "type": "integer",
                        "description": "保留最近几轮原文，默认 2",
                    },
                    "task_state": {
                        "type": "object",
                        "description": (
                            "任务状态，三个小节都必填且不能为空；缺任一小节整次不压缩。"
                        ),
                        "properties": {
                            "目标": {"type": "string"},
                            "硬性约束": {"type": "string"},
                            "当前状态": {"type": "string"},
                        },
                        "required": ["目标", "硬性约束", "当前状态"],
                    },
                    "done": {
                        "type": "string",
                        "description": "已完成子任务的关键结果；为空则摘要块里不写这一节，压缩照常成功",
                    },
                    "keep_units": {
                        "type": "array",
                        "description": (
                            "要求保留原文的单元闭区间列表，如 [[3, 5], [8, 8]]；"
                            "编号与提醒里的单元清单一致。越界、颠倒、重叠、相邻都整体拒绝。"
                        ),
                        "items": {
                            "type": "array",
                            "items": {"type": "integer"},
                            "minItems": 2,
                            "maxItems": 2,
                        },
                    },
                },
                "required": ["summary"],
            },
        },
    }


_UNIT_ROLE_LABEL = {"user": "用户", "assistant": "对影", "system": "系统", "tool": "工具"}


def _unit_list_lines(dialog: list[dict[str, Any]]) -> list[str]:
    """单元编号清单：每行一个单元，编号就是 message_units 的下标（keep_units 用同一套）。

    只写角色或工具名，**不摘正文**：这份清单拼进 system 消息，而正文可能是用户写的——
    把用户内容搬进 system 等于给提示注入开一条通道（审查发现，2026-12-06）。工具名由服务端
    定义，可以写。
    """
    lines: list[str] = []
    for index, unit in enumerate(message_units(dialog)):
        head = unit[0]
        if head.get("tool_calls"):
            label = str((head["tool_calls"][0].get("function") or {}).get("name") or "工具调用")
        else:
            label = _UNIT_ROLE_LABEL.get(str(head.get("role") or ""), "消息")
        lines.append(f"- 单元 {index}：{label}")
    return lines


def near_limit_nudge_text(
    *,
    chat_mode: str,
    usage_meta: dict[str, Any] | None,
    dialog: list[dict[str, Any]] | None = None,
) -> str:
    """dev 轨且用量接近上限时返回提醒；其它情况返回空串。

    传了 ``dialog`` 就在提醒后附一份单元编号清单（keep_units 用这套下标）；不传时文本
    与从前逐字相同——没有单元清单可依据的调用方不该凭空多出一段。
    """
    from tools.llm_route import CHAT_MODE_DEV, normalize_chat_mode

    if normalize_chat_mode(chat_mode) != CHAT_MODE_DEV:
        return ""
    if not (usage_meta or {}).get("near_limit"):
        return ""
    if not dialog:
        return NEAR_LIMIT_NUDGE
    lines = _unit_list_lines(dialog)
    if not lines:
        return NEAR_LIMIT_NUDGE
    return (
        NEAR_LIMIT_NUDGE
        + "\n\n以上标号对应下表各项（keep_units 用这套闭区间下标，相邻区间请并成一段）：\n"
        + "\n".join(lines)
    )


def with_compress_dialog_tool(
    tools: list[dict[str, Any]],
    *,
    chat_mode: str,
) -> list[dict[str, Any]]:
    """dev 轨追加 compress_dialog；其它轨从清单里拿掉。"""
    from tools.llm_route import CHAT_MODE_DEV, normalize_chat_mode

    rest = [
        tool
        for tool in tools
        if (tool.get("function") or {}).get("name") != COMPRESS_DIALOG_TOOL
    ]
    if normalize_chat_mode(chat_mode) != CHAT_MODE_DEV:
        return rest
    return [*rest, compress_dialog_tool_spec()]


def stable_session_key(session_key: str | None) -> str:
    """去掉空白。空串和 ``default`` 不是稳定会话键，返回空串。"""
    key = (session_key or "").strip()
    if not key or key == "default":
        return ""
    return key


def message_units(dialog: list[dict[str, Any]]) -> list[list[dict[str, Any]]]:
    """tool_calls 与其 tool 响应作为原子单元，禁止拆散。与 context_compress 同款切分。"""
    units: list[list[dict[str, Any]]] = []
    i = 0
    while i < len(dialog):
        m = dialog[i]
        if m.get("role") == "assistant" and m.get("tool_calls"):
            unit = [m]
            i += 1
            while i < len(dialog) and dialog[i].get("role") == "tool":
                unit.append(dialog[i])
                i += 1
            units.append(unit)
        else:
            units.append([m])
            i += 1
    return units


def _new_event_id() -> str:
    return uuid.uuid4().hex[:12]


def append_archive_event(
    working: list[dict[str, Any]],
    *,
    session_key: str,
    archive_dir: str | None = None,
    reason: str = "compress_dialog",
    fields: dict[str, Any] | None = None,
    at: datetime | None = None,
    event_id: str | None = None,
) -> tuple[str, dict[str, Any]]:
    """把一条事件追加到 append-only 归档（JSONL，一行一个事件）。返回 (归档路径, 引用)。

    同一天共用一个文件，会话靠 ``session`` 字段区分。``session_key`` 必须是稳定键。
    ``fields`` 接在原有四段（at / session / reason / messages）之后。``at`` 与
    ``event_id`` 可以由调用方先生成再传入——摘要块里要引用它们，而引用必须在写盘之前
    渲染好，这样写盘成了整个压缩里唯一可能失败的一步，失败时什么都没改。
    """
    key = stable_session_key(session_key)
    if not key:
        raise ValueError("需要稳定的 session_key")
    now = at or datetime.now()
    eid = event_id or _new_event_id()
    d = Path(archive_dir if archive_dir is not None else resolve_archive_dir())
    d.mkdir(parents=True, exist_ok=True)
    day = now.strftime("%Y-%m-%d")
    path = d / f"{day}.jsonl"
    event = {
        "at": now.isoformat(timespec="seconds"),
        "session": key,
        "reason": reason,
        "messages": working,
        **(fields or {}),
        "event_id": eid,
    }
    with path.open("a", encoding="utf-8") as f:
        f.write(json.dumps(event, ensure_ascii=False) + "\n")
    ref = {"date": day, "at": event["at"], "session": key, "event_id": eid}
    return str(path), ref


def archive_dialog(
    working: list[dict[str, Any]],
    *,
    session_key: str,
    archive_dir: str | None = None,
    reason: str = "compress_dialog",
) -> str:
    """把压缩前的原文追加到 append-only 归档（JSONL，一行一个事件）。返回归档路径。"""
    path, _ref = append_archive_event(
        working, session_key=session_key, archive_dir=archive_dir, reason=reason
    )
    return path


def locate_archive_event(
    ref: dict[str, Any] | None, *, archive_dir: str | Path | None = None
) -> dict[str, Any] | None:
    """按引用（date / session / event_id）在归档里找出对应的事件。

    引用会随响应回到壳，将来还会从壳手里传回来，所以 date 只认 YYYY-MM-DD，并且最终路径
    必须落在归档目录里——不让它带着路径分隔符或绝对路径读到别处。session 与 event_id
    必须是非空字符串：升级前的归档事件没有编号，缺编号的引用会把它们都命中。
    找不到返回 None；命中多于一条说明引用不唯一，抛 ValueError。写坏了的行跳过——解析不了的，
    或者解析出来不是对象的（null、数字、字符串）——不让一行脏数据挡住后面的事件。
    """
    date = str(ref.get("date") or "") if isinstance(ref, dict) else ""
    session = ref.get("session") if isinstance(ref, dict) else None
    event_id = ref.get("event_id") if isinstance(ref, dict) else None
    # 编号与会话键都必须是非空字符串：升级前的归档事件没有编号，缺编号的引用会拿 None == None
    # 命中它们——同一会话有多条时，要么分不清是哪一条，要么报「引用不唯一」
    if (
        not _ARCHIVE_DATE.fullmatch(date)
        or not isinstance(session, str)
        or not session
        or not isinstance(event_id, str)
        or not event_id
    ):
        return None
    root = Path(archive_dir if archive_dir is not None else resolve_archive_dir()).resolve()
    path = (root / f"{date}.jsonl").resolve()
    if path.parent != root or not path.exists():
        return None
    hits: list[dict[str, Any]] = []
    with path.open("r", encoding="utf-8") as f:
        for line in f:
            if not line.strip():
                continue
            try:
                event = json.loads(line)
            except json.JSONDecodeError:
                continue
            if not isinstance(event, dict):
                continue
            if event.get("session") == ref.get("session") and event.get("event_id") == ref.get("event_id"):
                hits.append(event)
    if not hits:
        return None
    if len(hits) > 1:
        raise ValueError("归档引用不唯一")
    return hits[0]


def _closed_range(lo: int, hi: int) -> list[list[int]]:
    return [[lo, hi]] if lo <= hi else []


def _ranges_from(indexes: set[int]) -> list[list[int]]:
    """下标集合 → 升序的闭区间列表（相邻下标并成一段）。"""
    ranges: list[list[int]] = []
    for i in sorted(indexes):
        if ranges and ranges[-1][1] + 1 == i:
            ranges[-1][1] = i
        else:
            ranges.append([i, i])
    return ranges


def _merged_archival_plan(
    units: list[list[dict[str, Any]]],
    keep_recent: int,
    keep_units: Any,
) -> tuple[bool, str | None, list[list[dict[str, Any]]], list[list[dict[str, Any]]], int, list[list[int]], list[list[int]]]:
    """保留 = 最近 keep_recent 轮 ∪ 提名区间。

    返回 (是否拒绝, 拒绝原因, old, keep, dropped_rounds, kept_ranges, archived_ranges)。
    提名区间不合规则整体拒绝：越界、重叠、乱序、相邻都不静默修复——相邻两段由模型自己并成
    一段；区间只挑整个单元，原子单元天然不被拆散。
    """
    from tools.context_compress import _units_to_rounds

    rounds = _units_to_rounds(units)
    if keep_recent <= 0 or len(rounds) <= keep_recent:
        recent_ids: set[int] = {id(u) for u in units}
        dropped = 0
    else:
        recent_ids = {id(u) for rnd in rounds[-keep_recent:] for u in rnd}
        dropped = len(rounds) - keep_recent

    nominated: set[int] = set()
    if keep_units is not None:
        if not isinstance(keep_units, list):
            return False, "keep_units 必须是闭区间列表，形如 [[3, 5]]", [], [], 0, [], []
        last_end = -1
        for span in keep_units:
            if not isinstance(span, list) or len(span) != 2:
                return False, "keep_units 必须是闭区间列表，形如 [[3, 5]]", [], [], 0, [], []
            lo, hi = span
            if isinstance(lo, bool) or isinstance(hi, bool) or not isinstance(lo, int) or not isinstance(hi, int):
                return False, "keep_units 的下标必须是整数", [], [], 0, [], []
            if lo < 0 or hi >= len(units):
                return False, f"keep_units 越界：[{lo}, {hi}]，可用范围 [0, {len(units) - 1}]", [], [], 0, [], []
            if lo > hi:
                return False, f"keep_units 区间颠倒：[{lo}, {hi}]", [], [], 0, [], []
            if last_end >= 0 and lo == last_end + 1:
                return False, f"keep_units 相邻区间须并成一段：[{last_end}, {hi}] 相邻", [], [], 0, [], []
            if lo <= last_end:
                return False, f"keep_units 须升序且互不重叠：[{lo}, {hi}] 与前一段冲突", [], [], 0, [], []
            nominated.update(range(lo, hi + 1))
            last_end = hi

    keep_idx = {i for i, u in enumerate(units) if id(u) in recent_ids} | nominated
    old_idx = set(range(len(units))) - keep_idx
    keep = [u for i, u in enumerate(units) if i in keep_idx]
    old = [u for i, u in enumerate(units) if i in old_idx]
    return True, None, old, keep, dropped, _ranges_from(keep_idx), _ranges_from(old_idx)


def _validate_task_state(task_state: Any) -> dict[str, str] | str:
    """task_state 必须含三个小节且都有内容；缺一返回原因字符串（渲染只认这一种顺序）。"""
    if task_state is None:
        return {}
    if not isinstance(task_state, dict):
        return "task_state 必须是对象，三个小节：目标、硬性约束、当前状态"
    missing = [s for s in TASK_STATE_SECTIONS if not str(task_state.get(s) or "").strip()]
    if missing:
        return f"task_state 缺少小节：{'、'.join(missing)}（三个小节必填：目标、硬性约束、当前状态）"
    return {s: str(task_state[s]) for s in TASK_STATE_SECTIONS}


_ARCHIVE_DATE = re.compile(r"\d{4}-\d{2}-\d{2}")
# 摘要块尾部的原文引用行。回落摘要的等价校验要用它把引用读回来。
_DIGEST_REF = re.compile(
    r"> 原文归档：(?P<date>\d{4}-\d{2}-\d{2}) · 事件 (?P<at>\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})"
    r" · 会话 (?P<session>[^\n]+?) · 编号 (?P<event_id>[0-9a-f]+)"
)


def apply_model_compression(
    working: list[dict[str, Any]],
    summary: str,
    *,
    keep_last_rounds: int = 2,
    session_key: str = "",
    archive_dir: str | None = None,
    est_tokens_before: int | None = None,
    chars_per_token: float = 2.0,
    model: str = "",
    task_state: dict[str, str] | None = None,
    done: str = "",
    keep_units: list[list[int]] | None = None,
) -> tuple[bool, dict[str, Any]]:
    """就地压缩 working：旧轮次归档后替换为模型写的摘要块，保留最近 keep_last_rounds 轮原文。

    返回 (是否压缩, 统计信息)。summary 为空或混进了摘要块的保留标记、轮数不足、缺少稳定
    session_key、或归档失败时不压缩（返回 False），working 保持原样。
    开头连续的 system 保留，摘要追加在最后一条后面。夹在对话中段的 system
    留在原位：落在保留轮里就还在工作副本里，落在旧轮里就跟旧轮一起归档。
    上一份摘要块（壳带回来的，也在最后一条头部 system 的尾部）并入本次压缩范围：
    随本次归档事件存档，由新摘要取代。
    kept_rounds / kept_units 按实际保留的轮和单元计数，不是入参本身。
    ``est_tokens_before`` / ``model`` 只用于记账：压缩前估算由调用方从 context_usage 传入
    （一处算、两处用），压缩后估算在这里用同一个 estimate_tokens 算。
    顺序是先算完、再写盘、最后才改写：写盘是唯一可能失败的一步，失败时什么都没改。
    working 列表就地修改（调用方持有引用的场景——agent_loop——无需再赋值）。
    """
    summary = (summary or "").strip()
    if not summary:
        return False, {"reason": "空摘要"}
    if DIGEST_START in summary or DIGEST_END in summary:
        # 标记是取下旧摘要块用的，正文里混进标记会让下一次剥离切错位置。不改写模型的文字，直接拒绝。
        return False, {"reason": "摘要含保留标记"}
    if done is not None and not isinstance(done, str):
        return False, {"reason": "done 必须是文本"}

    task_state_checked = _validate_task_state(task_state)
    if isinstance(task_state_checked, str):
        # 三小节缺一：不渲染缺项的状态块，整次拒绝、不归档
        return False, {"reason": task_state_checked}
    done = (done or "").strip()
    if DIGEST_START in done or DIGEST_END in done:
        return False, {"reason": "done 含保留标记"}

    from tools.context_compress import _units_to_rounds, estimate_tokens

    # 只剥开头连续的 system。中段 system 留在对话流里，随所在轮保留或归档。
    head: list[dict[str, Any]] = []
    idx = 0
    while idx < len(working) and working[idx].get("role") == "system":
        head.append(dict(working[idx]))
        idx += 1
    dialog = working[idx:]
    units = message_units(dialog)
    key = stable_session_key(session_key)
    ok_plan, plan_reason, old_units, keep_plan, dropped_rounds, kept_ranges, archived_ranges = (
        _merged_archival_plan(units, keep_last_rounds, keep_units)
    )
    if not ok_plan:
        return False, {"reason": plan_reason, "units": len(units)}
    if not old_units:
        return False, {"reason": "轮数不足", "units": len(units)}
    if not key:
        return False, {"reason": "需要稳定的 session_key"}

    archived = [u for unit in old_units for u in unit]

    # 上一份摘要块：从最后一条头部 system 的尾部整块取下，随本次事件存档。
    if head:
        head[-1] = dict(head[-1])
        base, superseded = split_digest_block(head[-1].get("content") or "")
    else:
        base, superseded = "", ""

    # 先把一切算好：归档事件的引用要写进摘要块，而摘要块要在改写之前渲染完。
    at = datetime.now()
    event_id = _new_event_id()
    ref = {"date": at.strftime("%Y-%m-%d"), "at": at.isoformat(timespec="seconds"), "session": key, "event_id": event_id}
    digest_block = render_digest_block(summary, ref, task_state=task_state_checked, done=done)
    if head:
        new_head = [*head[:-1], {**head[-1], "content": base + _BLOCK_SEP + digest_block}]
    else:
        new_head = [{"role": "system", "content": digest_block}]
    new_working: list[dict[str, Any]] = [*new_head, *[dict(m) for unit in keep_plan for m in unit]]

    fields = {
        "summary": summary,
        "archived_unit_ranges": archived_ranges,
        "kept_unit_ranges": kept_ranges,
        "archived_units": len(old_units),
        "kept_units": len(keep_plan),
        "trigger": "model",
        "est_tokens_before": est_tokens_before,
        "est_tokens_after": estimate_tokens(new_working, chars_per_token=chars_per_token),
        "model": model or "",
        "superseded_digest": superseded,
    }
    # 结构化摘要的小节随账目一起存档：摘要块里写了什么，账上就有什么。没给就不写这两个键，
    # 旧式调用的归档行保持原样。
    if task_state_checked:
        fields["task_state"] = task_state_checked
    if done:
        fields["done"] = done

    # 再写盘：整个压缩里唯一可能失败的一步。归档失败一律视为未压缩。
    try:
        archive_path, ref = append_archive_event(
            archived,
            session_key=key,
            archive_dir=archive_dir,
            fields=fields,
            at=at,
            event_id=event_id,
        )
    except (OSError, TypeError, ValueError) as exc:
        log.warning("[compress_dialog] 归档失败，视为未压缩：%s", exc, exc_info=True)
        return False, {"reason": "归档失败", "error": str(exc)}

    # 最后才改写工作副本。
    working[:] = new_working
    stats = {
        "archived_messages": len(archived),
        # 其中属于壳的历史的那几条（user / assistant 文本）。壳拿它对位，口径要与 history 一致。
        "archived_history": len(_client_history(archived)),
        "kept_rounds": len(_units_to_rounds(keep_plan)),
        "kept_units": len(keep_plan),
        "dropped_rounds": dropped_rounds,
        "archive_path": archive_path,
        "archive_ref": ref,
        "digest": digest_block,
        "summary": summary,
        "archived_units": len(old_units),
        "est_tokens_before": est_tokens_before,
        "est_tokens_after": fields["est_tokens_after"],
    }
    return True, stats


def render_digest_block(
    summary: str,
    ref: dict[str, Any],
    *,
    task_state: dict[str, str] | None = None,
    done: str = "",
) -> str:
    """模型压缩的摘要块全文。summary 原样放在最后；块尾的原文引用只写日期、时间、会话键、编号。

    可选小节按固定顺序排在引言与 summary 之间：任务状态、已完成子任务的关键结果
    （``done`` 为空不出这一节）。三个小节的键名是渲染出来的顺序，与入参的键序无关。
    """
    lines = [DIGEST_START, MODEL_DIGEST_TITLE, "", MODEL_DIGEST_LEDE]
    if task_state:
        lines += ["", TASK_STATE_TITLE]
        for section in TASK_STATE_SECTIONS:
            lines += ["", f"### {section}", str(task_state.get(section) or "")]
    if done:
        lines += ["", DONE_TITLE, "", done]
    lines += [
        "",
        summary,
        "",
        f"> 原文归档：{ref['date']} · 事件 {ref['at']} · 会话 {ref['session']} · 编号 {ref['event_id']}",
        DIGEST_END,
    ]
    return "\n".join(lines)


def split_digest_block(content: str) -> tuple[str, str]:
    """把一段 system 内容拆成 (摘要块以外的部分, 摘要块全文)。没有摘要块时第二项是空串。

    摘要块连同它前面的分隔符一起取下；后面若还接着别的块（例如提醒），分隔结构保持原样。
    标记不成对的当作没有，不碰原内容。
    """
    start = content.find(DIGEST_START)
    if start < 0:
        return content, ""
    end = content.find(DIGEST_END, start)
    if end < 0:
        return content, ""
    end += len(DIGEST_END)
    lead = start - len(_BLOCK_SEP) if content[:start].endswith(_BLOCK_SEP) else start
    return content[:lead] + content[end:], content[start:end]


def normalize_carried_digest(carried_digest: str | None) -> str:
    """壳带回来的摘要块：只认标记成对的那一份，标记以外的东西不要；残缺或超长的返回空串。"""
    text = str(carried_digest or "")
    if not text:
        return ""
    start = text.find(DIGEST_START)
    if start < 0:
        return ""
    end = text.find(DIGEST_END, start + len(DIGEST_START))
    if end < 0:
        return ""
    block = text[start : end + len(DIGEST_END)]
    return block if len(block) <= MAX_CARRIED_DIGEST_CHARS else ""


def digest_ref_from_block(block: str) -> dict[str, Any] | None:
    """摘要块尾部那行「原文归档」里的引用。没有这一行、或格式不对，返回 None。"""
    match = _DIGEST_REF.search(block)
    if not match:
        return None
    return {
        "date": match.group("date"),
        "at": match.group("at"),
        "session": match.group("session"),
        "event_id": match.group("event_id"),
    }


def verify_carried_digest(block: str, *, archive_dir: str | Path | None = None) -> bool:
    """壳带回来的摘要块是不是服务端真的产出过的那一份。

    等价校验，不需要密钥：块尾的引用必须能在归档里找到对应事件，并且用该事件的内容
    （摘要、任务状态、done、引用）重新渲染出来的块与带回来的逐字相同。伪造者要能凑出这
    一份，得先猜中 12 位事件编号，还得知道当时写进归档的摘要与结构化小节——只打得通
    /api/chat 的一方拿不到这些。
    """
    ref = digest_ref_from_block(block)
    if ref is None:
        return False
    event = locate_archive_event(ref, archive_dir=archive_dir)
    if not isinstance(event, dict):
        return False
    at = str(event.get("at") or "")
    expected_ref = {
        "date": at[:10],
        "at": at,
        "session": str(event.get("session") or ""),
        "event_id": str(event.get("event_id") or ""),
    }
    if any(not expected_ref[key] for key in expected_ref):
        return False
    expected = render_digest_block(
        str(event.get("summary") or ""),
        expected_ref,
        task_state=event.get("task_state") if isinstance(event.get("task_state"), dict) else None,
        done=str(event.get("done") or ""),
    )
    return expected == block


def attach_carried_digest(
    messages: list[dict[str, Any]],
    carried_digest: str | None,
    *,
    archive_dir: str | Path | None = None,
) -> list[dict[str, Any]]:
    """把壳带回来的摘要块接回最后一条头部 system 的尾部——压缩时它就在那里。

    接之前先验一遍：块尾引用要指得到归档事件，且重新渲染出来与带回来的逐字相同。
    验不过的当作没带（原样返回入参），不让一条能随便填的文本进 system。
    """
    block = normalize_carried_digest(carried_digest)
    if not block:
        return messages
    if not verify_carried_digest(block, archive_dir=archive_dir):
        log.warning("[compress_dialog] 回落摘要验不过，按未带处理")
        return messages
    head_end = 0
    while head_end < len(messages) and messages[head_end].get("role") == "system":
        head_end += 1
    if not head_end:
        return [{"role": "system", "content": block}, *messages]
    out = list(messages)
    out[head_end - 1] = dict(messages[head_end - 1])
    out[head_end - 1]["content"] = (messages[head_end - 1].get("content") or "") + _BLOCK_SEP + block
    return out


def _client_history(messages: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """压缩后工作副本里来自壳的历史的那部分。

    壳的历史只有 user / assistant 文本；本轮的工具往返（带 tool_calls 的 assistant 与 tool
    响应）在压缩之后还会继续追加，不属于历史。头部与中段的 system 由服务端每轮重建，也不算。
    """
    return [
        {"role": m["role"], "content": m.get("content") or ""}
        for m in messages
        if m.get("role") in ("user", "assistant") and not m.get("tool_calls")
    ]


def _rejected(reason: str) -> dict[str, Any]:
    return {"ok": False, "text": "未压缩：" + reason, "result": None}


def compress_dialog_off_track(*, chat_mode: str) -> dict[str, Any] | None:
    """非 dev 轨：清单里没有这个工具，模型仍可能硬发同名调用——执行前按轨道再挡一次。

    dev 轨返回 None（照常执行）；其它轨返回与 ``compress_dialog_outcome`` 同形态的拒绝，
    ``result`` 为 None，不归档、不出门。不挡的后果比压缩本身重：壳会采纳，而陪伴轨的
    摘要带不回服务端，被压掉的陪伴对话就真的没了。
    """
    from tools.llm_route import CHAT_MODE_DEV, normalize_chat_mode

    if normalize_chat_mode(chat_mode) == CHAT_MODE_DEV:
        return None
    return _rejected("compress_dialog 只在开发轨可用，陪伴内容不做压缩，请直接回复")


def compress_dialog_outcome(
    working: list[dict[str, Any]],
    arguments: dict[str, Any] | str,
    *,
    session_key: str,
    archive_dir: str | None = None,
    est_tokens_before: int | None = None,
    chars_per_token: float = 2.0,
    model: str = "",
) -> dict[str, Any]:
    """执行模型的 compress_dialog 调用，返回 {ok, text, result}。

    ``text`` 是给模型看的短句；``result`` 是给壳的压缩结果，未压缩时为 None：
    ``messages`` 是归档后那一刻的工作副本原样，``history`` / ``dropped`` / ``digest`` 是
    壳采纳时要用的（``dropped`` 只数壳的历史里被取代的条数，与 ``history`` 同口径）。
    要不要出门由调用方再判一次——机械兜底触发过的那一轮不出门。
    """
    if isinstance(arguments, str):
        try:
            parsed = json.loads(arguments) if arguments.strip() else {}
        except json.JSONDecodeError:
            return _rejected("参数不是合法 JSON")
    else:
        parsed = arguments
    if not isinstance(parsed, dict):
        return _rejected("参数不是对象")
    raw_keep = parsed.get("keep_last_rounds", 2)
    try:
        keep_last_rounds = int(raw_keep)
    except (TypeError, ValueError):
        keep_last_rounds = 2
    ok, stats = apply_model_compression(
        working,
        str(parsed.get("summary") or ""),
        keep_last_rounds=keep_last_rounds,
        session_key=session_key,
        archive_dir=archive_dir,
        est_tokens_before=est_tokens_before,
        chars_per_token=chars_per_token,
        model=model,
        task_state=parsed.get("task_state"),
        done=parsed.get("done"),  # 不是文本就由 apply 拒绝，不在这里悄悄改成空串
        keep_units=parsed.get("keep_units"),
    )
    if not ok:
        return _rejected(str(stats.get("reason") or "未执行"))
    snapshot = copy.deepcopy(working)  # 归档刚完成，本轮其余消息还没追加
    return {
        "ok": True,
        "text": (
            f"已压缩。归档 {stats['archived_messages']} 条旧消息，"
            f"保留 {stats['kept_rounds']} 轮（{stats['kept_units']} 个单元）。"
            f"原文在 {stats['archive_path']}。"
        ),
        "result": {
            "messages": snapshot,
            "history": _client_history(snapshot),
            "dropped": stats["archived_history"],
            "digest": stats["digest"],
            "summary": stats["summary"],
            "archive": stats["archive_ref"],
            "est_tokens_before": stats["est_tokens_before"],
            "est_tokens_after": stats["est_tokens_after"],
        },
    }
