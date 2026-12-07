"""仓库根目录记忆上浮引擎的适配器。

引擎就是本仓库根目录的 engine/surface.mjs，不在 session/ 里再放一份。
只通过子进程调用 `node engine/surface.mjs --json`。默认关闭；
Node 缺失或引擎文件不见时失败软返回。
"""

from __future__ import annotations

import json
import logging
import re
import shutil
import subprocess
from pathlib import Path
from typing import Any, Callable

import yaml

from tools.recall_gate import filter_prefetch_keywords, should_prefetch_scope
from tools.retrieval_context import build_retrieval_scope, keywords_for_scope
from tools.trace import ToolTrace

log = logging.getLogger("duiying.open_surface")

ROOT = Path(__file__).resolve().parent.parent
REPO_ROOT = ROOT.parent
ENGINE_SURFACE = REPO_ROOT / "engine" / "surface.mjs"
ENGINE_MCP = REPO_ROOT / "mcp" / "server.mjs"

CHANNEL = "公开上浮引擎"
HEADING = f"## [{CHANNEL}]"

_FLAG_RE = re.compile(r"--[A-Za-z][A-Za-z0-9-]*")
_EXTRA_ARG_RE = re.compile(r"^[\w./:=,@+\-]+$", re.UNICODE)

Runner = Callable[[list[str], float], subprocess.CompletedProcess[str]]


def _as_bool(value: Any, default: bool) -> bool:
    if isinstance(value, bool):
        return value
    if value is None:
        return default
    if isinstance(value, str):
        return value.strip().lower() in {"1", "true", "yes", "on"}
    return bool(value)


def _as_int(value: Any, default: int, *, lo: int, hi: int) -> int:
    try:
        n = int(value)
    except (TypeError, ValueError):
        n = default
    return max(lo, min(hi, n))


def load_open_surface_cfg() -> dict[str, Any]:
    """读 config.yaml → memory.open_surface，缺省全部安全（enabled=false）。"""
    path = ROOT / "config.yaml"
    raw: dict[str, Any] = {}
    if path.is_file():
        data = yaml.safe_load(path.read_text(encoding="utf-8")) or {}
        block = (data.get("memory") or {}).get("open_surface") or {}
        if isinstance(block, dict):
            raw = block
    roots = raw.get("roots") or []
    if isinstance(roots, str):
        roots = [roots]
    exclude = raw.get("exclude") or []
    if isinstance(exclude, str):
        exclude = [exclude]
    extra = raw.get("extra_args") or []
    if isinstance(extra, str):
        extra = [extra]
    return {
        "enabled": _as_bool(raw.get("enabled"), False),
        "script": str(raw.get("script") or "").strip(),
        "mcp_script": str(raw.get("mcp_script") or "").strip(),
        "node": str(raw.get("node") or "node").strip() or "node",
        "command": raw.get("command"),
        "roots": [str(r).strip() for r in roots if str(r).strip()],
        "timeout_seconds": _as_int(raw.get("timeout_seconds"), 8, lo=1, hi=60),
        "limit": _as_int(raw.get("limit"), 5, lo=1, hi=20),
        "json": _as_bool(raw.get("json"), True),
        "detail": _as_bool(raw.get("detail"), False),
        "links": _as_bool(raw.get("links"), True),
        "exclude": [str(x).strip() for x in exclude if str(x).strip()],
        "gate": _as_bool(raw.get("gate"), True),
        "rerank": _as_bool(raw.get("rerank"), False),
        "extra_args": [str(x) for x in extra],
        "max_chars": _as_int(raw.get("max_chars"), 1800, lo=200, hi=8000),
    }


def open_surface_enabled() -> bool:
    return bool(load_open_surface_cfg().get("enabled"))


def _resolve_path(raw: str) -> Path:
    path = Path(raw).expanduser()
    if not path.is_absolute():
        path = ROOT / path
    return path


def resolve_surface_script(cfg: dict[str, Any] | None = None) -> Path:
    """script 留空时用仓库根目录的 engine/surface.mjs。"""
    cfg = cfg if cfg is not None else load_open_surface_cfg()
    explicit = str(cfg.get("script") or "").strip()
    if explicit:
        return _resolve_path(explicit)
    return ENGINE_SURFACE


def resolve_mcp_script(cfg: dict[str, Any] | None = None) -> Path:
    """mcp_script 留空时用仓库根目录的 mcp/server.mjs。"""
    cfg = cfg if cfg is not None else load_open_surface_cfg()
    explicit = str(cfg.get("mcp_script") or "").strip()
    if explicit:
        return _resolve_path(explicit)
    script = str(cfg.get("script") or "").strip()
    if script:
        return _resolve_path(script).parent.parent / "mcp" / "server.mjs"
    return ENGINE_MCP


def root_block_reason(root: Path) -> str | None:
    """None 表示这个根可以交给引擎。"""
    if not root.exists():
        return f"根目录不存在：{root}"
    if not root.is_dir():
        return f"根必须是 Markdown 目录：{root}"
    return None


def _memory_scope(
    dialog: list[dict[str, Any]] | None,
    user_text: str | None,
) -> dict[str, Any]:
    mem: dict[str, Any] = {}
    cfg_path = ROOT / "config.yaml"
    if cfg_path.is_file():
        data = yaml.safe_load(cfg_path.read_text(encoding="utf-8")) or {}
        mem = data.get("memory") or {}
    text = (user_text or "").strip()
    msgs = dialog if dialog is not None else (
        [{"role": "user", "content": text}] if text else []
    )
    return build_retrieval_scope(
        msgs,
        max_user_turns=int(mem.get("retrieval_context_turns", 4)),
        assistant_tail_chars=int(mem.get("retrieval_assistant_tail", 240)),
    )


def _safe_keywords(keywords: list[str]) -> list[str]:
    out: list[str] = []
    for kw in keywords:
        clean = kw.strip().replace(",", " ").replace("，", " ")
        clean = re.sub(r"\s+", " ", clean).strip()
        if not clean or clean.startswith("-"):
            continue
        out.append(clean[:80])
    return out


def _advertised_flags(script: Path) -> set[str]:
    try:
        text = script.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return set()
    return set(_FLAG_RE.findall(text))


def _executable_ready(exe: str) -> bool:
    path = Path(exe)
    if path.is_file():
        return True
    return shutil.which(exe) is not None


def _command_prefix(cfg: dict[str, Any]) -> tuple[list[str] | None, str | None]:
    command = cfg.get("command")
    if isinstance(command, list) and command:
        return [str(x) for x in command if str(x).strip()], None
    if isinstance(command, str) and command.strip():
        # 不用 shell。按空白切开，路径里不要带空格；有空格请写成 YAML 列表。
        return command.split(), None
    return [str(cfg.get("node") or "node"), str(resolve_surface_script(cfg))], None


def _script_from_prefix(prefix: list[str]) -> Path | None:
    for part in prefix[1:]:
        if part.endswith(".mjs") or part.endswith(".js"):
            return Path(part)
    return None


def usable_roots(cfg: dict[str, Any]) -> tuple[list[Path], list[str]]:
    ok: list[Path] = []
    errors: list[str] = []
    seen: set[Path] = set()
    for raw in cfg.get("roots") or []:
        path = _resolve_path(str(raw))
        try:
            key = path.resolve()
        except OSError:
            key = path
        if key in seen:
            continue
        seen.add(key)
        reason = root_block_reason(path)
        if reason:
            errors.append(reason)
            continue
        ok.append(path)
    return ok, errors


def build_argv(cfg: dict[str, Any], query: str, roots: list[Path]) -> tuple[list[str] | None, str | None]:
    if not _as_bool(cfg.get("json"), True):
        return None, "本适配器只消费 --json。请保持 memory.open_surface.json: true。"
    prefix, err = _command_prefix(cfg)
    if err or not prefix:
        return None, err or "无法组装命令"
    script = _script_from_prefix(prefix)
    if script is not None and not script.is_file():
        return None, (
            f"上浮引擎文件不在：`{script}`。"
            "默认使用仓库根目录的 engine/surface.mjs；"
            "若改了 script，请指回该文件。需要 Node 18+。"
        )
    exe = prefix[0]
    if not _executable_ready(exe):
        return None, (
            f"公开上浮引擎未安装：找不到 `{exe}`。请安装 Node 18+ 并确认在 PATH 中，"
            "或把 memory.open_surface.node 写成可执行文件绝对路径。"
        )
    flags = _advertised_flags(script) if script is not None else set()
    argv = [*prefix, query, "--json", "--limit", str(cfg.get("limit") or 5)]
    for root in roots:
        argv.extend(["--root", str(root)])
    if cfg.get("detail"):
        argv.append("--detail")
    if not cfg.get("links", True):
        argv.append("--no-links")
    for name in cfg.get("exclude") or []:
        argv.extend(["--exclude", str(name)])
    if cfg.get("rerank") and "--rerank" in flags:
        argv.append("--rerank")
    if cfg.get("gate") and "--gate" in flags:
        argv.append("--gate")
    if not cfg.get("gate") and "--no-gate" in flags:
        argv.append("--no-gate")
    for extra in cfg.get("extra_args") or []:
        token = str(extra).strip()
        if not token:
            continue
        if not _EXTRA_ARG_RE.match(token):
            return None, f"extra_args 含无法安全传递的参数：{token!r}"
        argv.append(token)
    return argv, None


def parse_surface_stdout(text: str) -> dict[str, Any]:
    raw = (text or "").strip()
    if not raw:
        raise ValueError("引擎没有输出")
    try:
        data = json.loads(raw)
    except json.JSONDecodeError:
        start = raw.find("{")
        end = raw.rfind("}")
        if start < 0 or end <= start:
            raise
        data = json.loads(raw[start : end + 1])
    if not isinstance(data, dict):
        raise ValueError("JSON 不是对象")
    return data


def format_surface_block(payload: dict[str, Any], *, max_chars: int) -> str | None:
    """保留引擎给出的顺序（词面命中在前）。不在 Python 里重排。"""
    results = payload.get("results")
    if not isinstance(results, list) or not results:
        return None
    hint = str(payload.get("hint") or "除非对方问起或自然相关，不要主动罗列这些记忆。").strip()
    lines = [
        HEADING,
        "",
        hint,
        "本块来自仓库根目录的记忆上浮引擎。",
        "",
    ]
    kept = 0
    for item in results:
        if not isinstance(item, dict):
            continue
        path = str(item.get("path") or "").strip()
        if not path:
            continue
        title = str(item.get("title") or path).strip()
        date = str(item.get("date") or "").strip()
        root = str(item.get("root") or "").strip().rstrip("/\\")
        shown = f"{root}/{path}" if root else path
        prefix = f"[{date}] " if date else ""
        lines.append(f"- {prefix}{title} —— {shown}")
        links = item.get("links") or []
        if isinstance(links, str):
            links = [links]
        if isinstance(links, list):
            clean = [str(x).strip() for x in links if str(x).strip()]
            if clean:
                lines.append("  关联: " + ", ".join(clean))
        note = str(item.get("note") or "").strip()
        if note:
            lines.append(f"  {note}")
        excerpt = str(item.get("excerpt") or "").strip()
        if excerpt:
            lines.append(f"  摘录: {excerpt}")
        kept += 1
    if kept == 0:
        return None
    text = "\n".join(lines).strip()
    if len(text) > max_chars:
        text = text[: max_chars - 1].rstrip() + "…"
    return text


def failure_block(message: str) -> str:
    return (
        f"{HEADING}\n\n"
        "本通道未就绪，已跳过："
        f"{message}"
    )


def _default_runner(argv: list[str], timeout: float) -> subprocess.CompletedProcess[str]:
    proc = subprocess.Popen(
        argv,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    try:
        stdout, stderr = proc.communicate(timeout=timeout)
    except subprocess.TimeoutExpired:
        proc.kill()
        proc.communicate()
        raise
    return subprocess.CompletedProcess(argv, proc.returncode or 0, stdout, stderr)


def _trace(ok: bool, summary: str, *, query: str = "", chars: int = 0) -> ToolTrace:
    return ToolTrace(
        name="open_surface",
        arguments={"query": query},
        ok=ok,
        summary=summary,
        chars=chars,
    )


def prefetch_open_surface(
    user_text: str | None = None,
    *,
    dialog: list[dict[str, Any]] | None = None,
    chat_mode: str = "companion",
    cfg: dict[str, Any] | None = None,
    runner: Runner | None = None,
) -> tuple[str | None, list[ToolTrace]]:
    """会话检索通道。关闭、被门控拦住、或无词时返回空，不抛异常。"""
    cfg = cfg if cfg is not None else load_open_surface_cfg()
    if not _as_bool(cfg.get("enabled"), False):
        return None, []

    scope = _memory_scope(dialog, user_text)
    # 门控只挡问候和过短的句子，不按开发轨把这条 Markdown 通道整段关掉。
    if _as_bool(cfg.get("gate"), True) and not should_prefetch_scope(
        scope, chat_mode=chat_mode, dev=False
    ):
        return None, []

    keywords = _safe_keywords(filter_prefetch_keywords(keywords_for_scope(scope)))
    if not keywords:
        latest = (scope.get("latest") or "").strip()
        if latest:
            keywords = _safe_keywords([latest[:40]])
    if not keywords:
        return None, []
    query = ",".join(keywords)

    roots, root_errors = usable_roots(cfg)
    if root_errors or not roots:
        message = "；".join(root_errors) if root_errors else (
            "未配置 memory.open_surface.roots。roots 为空时不扫描；"
            "把要检索的 Markdown 目录写进去。"
        )
        log.warning("[公开上浮] %s", message)
        block = failure_block(message)
        return block, [_trace(False, f"公开上浮未就绪：{message[:180]}", query=query, chars=len(block))]

    argv, err = build_argv(cfg, query, roots)
    if err or not argv:
        message = err or "无法组装命令"
        log.warning("[公开上浮] %s", message)
        block = failure_block(message)
        return block, [_trace(False, f"公开上浮未就绪：{message[:180]}", query=query, chars=len(block))]

    run = runner or _default_runner
    timeout = float(cfg.get("timeout_seconds") or 8)
    try:
        completed = run(argv, timeout)
    except subprocess.TimeoutExpired:
        message = f"引擎超时（>{timeout:.0f}s），本通道已跳过。"
        log.warning("[公开上浮] %s", message)
        block = failure_block(message)
        return block, [_trace(False, f"公开上浮超时：{query}", query=query, chars=len(block))]
    except FileNotFoundError as exc:
        message = f"公开上浮引擎未安装：{exc}。"
        log.warning("[公开上浮] %s", message)
        block = failure_block(message)
        return block, [_trace(False, f"公开上浮未就绪：{message[:180]}", query=query, chars=len(block))]
    except OSError as exc:
        message = f"无法启动引擎：{exc}。"
        log.warning("[公开上浮] %s", message)
        block = failure_block(message)
        return block, [_trace(False, f"公开上浮未就绪：{message[:180]}", query=query, chars=len(block))]

    stderr = (completed.stderr or "").strip()
    if completed.returncode != 0:
        detail = stderr.replace("\n", " ")[:180] or f"退出码 {completed.returncode}"
        message = f"引擎退出 {completed.returncode}：{detail}"
        log.warning("[公开上浮] %s", message)
        block = failure_block(message)
        return block, [_trace(False, f"公开上浮失败：{detail}", query=query, chars=len(block))]

    try:
        payload = parse_surface_stdout(completed.stdout or "")
    except (ValueError, json.JSONDecodeError) as exc:
        message = f"引擎输出不是 JSON（{exc}）。确认 surface.mjs 支持 --json。"
        log.warning("[公开上浮] %s", message)
        block = failure_block(message)
        return block, [_trace(False, f"公开上浮失败：{message[:180]}", query=query, chars=len(block))]

    block = format_surface_block(payload, max_chars=int(cfg.get("max_chars") or 1800))
    if not block:
        return None, [_trace(True, f"公开上浮「{query}」→ 无命中", query=query)]
    log.info("[公开上浮] %s → %s 字", query, len(block))
    return block, [_trace(True, f"公开上浮「{query}」→ 有路标", query=query, chars=len(block))]


def prepare_mcp_launch(cfg: dict[str, Any] | None = None) -> dict[str, Any] | str:
    """给 MCP 预设用：解析本仓 mcp/server.mjs 与 DUIYING_ROOTS。不启动进程。失败返回说明文字。"""
    cfg = cfg if cfg is not None else load_open_surface_cfg()
    script = resolve_mcp_script(cfg)
    if not script.is_file():
        return (
            f"找不到仓库 MCP 入口 `{script}`。"
            "预设保持关闭，不会写入已安装列表。"
        )
    roots, errors = usable_roots(cfg)
    if errors or not roots:
        detail = "；".join(errors) if errors else "roots 为空"
        return (
            f"不能安装公开上浮 MCP：{detail} "
            "DUIYING_ROOTS 为空时上游会扫描进程当前目录，因此这里拒绝安装。"
        )
    env = {"DUIYING_ROOTS": ";".join(str(p) for p in roots)}
    exclude = [str(x) for x in (cfg.get("exclude") or []) if str(x).strip()]
    if exclude:
        env["DUIYING_EXCLUDE"] = ";".join(exclude)
    node = str(cfg.get("node") or "node")
    return {"command": node, "args": [str(script)], "env": env}
