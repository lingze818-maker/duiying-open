from __future__ import annotations



import json

from datetime import datetime

from typing import Any

from zoneinfo import ZoneInfo



from tools.memory_tools import list_memory_index

from tools.retrieval.backend import get_backend

from tools.retrieval.log_backend import get_log_backend

from tools.verbatim_sources import verbatim_enabled

from tools.mcp.schema import parse_qualified_name





def _parse_args(arguments: dict[str, Any] | str) -> dict[str, Any] | str:

    if isinstance(arguments, str):

        try:

            return json.loads(arguments) if arguments.strip() else {}

        except json.JSONDecodeError:

            return f"错误：工具参数不是合法 JSON：{arguments[:200]}"

    return arguments





def execute_native_tool(name: str, arguments: dict[str, Any]) -> str:

    if name == "list_memory":

        return list_memory_index()

    if name == "search_memory":

        query = str(arguments.get("query", "")).strip()

        if not query:

            return "错误：缺少 query 参数。"

        if arguments.get("precise", True):

            text, _ok = get_backend().search(query)

            return text

        from tools.memory_tools import search_memory_files



        return search_memory_files(query)

    if name == "read_memory":

        target = str(arguments.get("target", "")).strip()

        if not target:

            return "错误：缺少 target 参数。"

        section = str(arguments.get("section", "") or arguments.get("query", "")).strip()

        backend = get_backend()

        if section:

            text, _summary = backend.read_section(target, section)

            return text

        return backend.read_full(target)

    if name == "search_log":

        if not verbatim_enabled():

            return "错误：逐字检索未启用。"

        query = str(arguments.get("query", "")).strip()

        if not query:

            return "错误：缺少 query 参数。"

        text, _ok = get_log_backend().search(query)

        return text

    if name == "read_log":

        if not verbatim_enabled():

            return "错误：逐字检索未启用。"

        date = str(arguments.get("date", "") or "").strip() or None

        file = str(arguments.get("file", "") or "").strip() or None

        source = str(arguments.get("source", "") or "auto").strip() or "auto"

        offset = int(arguments.get("offset", 0) or 0)

        max_chars = arguments.get("max_chars")

        if max_chars is not None:

            max_chars = int(max_chars)

        text, _ok = get_log_backend().read(

            date=date,

            file=file,

            source=source,

            offset=offset,

            max_chars=max_chars,

        )

        return text

    if name == "get_current_time":

        tz = str(arguments.get("timezone", "Asia/Shanghai")).strip() or "Asia/Shanghai"

        try:

            now = datetime.now(ZoneInfo(tz))

        except Exception:

            now = datetime.now()

            tz = "local"

        wd = "一二三四五六日"[now.weekday()]

        return now.strftime(f"%Y-%m-%d %H:%M:%S 星期{wd} ({tz})")

    if name == "search_events":
        from tools.events.search import search_events as _search_events

        query = str(arguments.get("query", "")).strip()
        et = str(arguments.get("event_type", "") or "").strip() or None
        text, _ok = _search_events(query, event_type=et)
        return text

    if name == "get_event":
        from tools.events.search import get_event as _get_event

        eid = int(arguments.get("id", 0) or 0)
        text, _ok = _get_event(eid)
        return text

    if name == "search_files":
        from tools.retrieval.files_fts import search_files_db

        query = str(arguments.get("query", "")).strip()
        text, _ok = search_files_db(query)
        return text

    if name == "read_file":
        from tools.files_tools import read_indexed_file

        path = str(arguments.get("path", "")).strip()
        offset = int(arguments.get("offset", 0) or 0)
        text, ok = read_indexed_file(path, offset=offset)
        if ok:
            return text
        from tools.dev_tools import dev_tools_enabled, read_workspace_file

        if dev_tools_enabled():
            text2, _ok2 = read_workspace_file(path, offset=offset)
            return text2
        return text

    if name == "apply_patch":
        from tools.dev_tools import apply_workspace_patch

        path = str(arguments.get("path", "")).strip()
        old_text = str(arguments.get("old_text", ""))
        new_text = str(arguments.get("new_text", ""))
        confirm = bool(arguments.get("confirm"))
        text, _ok = apply_workspace_patch(path, old_text, new_text, confirm=confirm)
        return text

    return f"错误：未知工具 `{name}`。"





async def execute_tool_async(name: str, arguments: dict[str, Any] | str) -> str:

    parsed = _parse_args(arguments)

    if isinstance(parsed, str):

        return parsed

    args = parsed



    if parse_qualified_name(name):

        from tools.mcp import get_mcp_manager



        return await get_mcp_manager().call(name, args)

    if name == "install_mcp_server":
        from tools.mcp_install import install_mcp_server

        server_id = str(args.get("server_id", "")).strip()
        npm_package = str(args.get("npm_package", "") or "").strip()
        command = str(args.get("command", "") or "").strip()
        launch = args.get("launch_args") or []
        if not isinstance(launch, list):
            launch = []
        launch = [str(x) for x in launch]
        extra = args.get("extra_args") or []
        if not isinstance(extra, list):
            extra = []
        extra = [str(x) for x in extra]
        confirm = bool(args.get("confirm"))
        desc = str(args.get("description") or "")
        text, _ok = await install_mcp_server(
            server_id,
            npm_package,
            extra_args=extra,
            command=command,
            launch_args=launch,
            description=desc,
            confirm=confirm,
        )
        return text

    if name == "install_mcp_preset":
        from tools.mcp_presets import install_mcp_preset

        preset_id = str(args.get("preset_id", "")).strip()
        confirm = bool(args.get("confirm"))
        text, _ok = await install_mcp_preset(preset_id, confirm=confirm)
        return text

    if name == "list_mcp_presets":
        from tools.mcp_presets import list_mcp_presets_text

        return list_mcp_presets_text()

    if name == "list_mcp_servers":
        from tools.mcp_install import format_installed_for_api
        import json

        return json.dumps(format_installed_for_api(), ensure_ascii=False, indent=2)

    if name == "run_maintenance_task":
        from tools.toolbox_runner import list_tasks, run_task

        task_id = str(args.get("task_id", "")).strip()
        confirm = bool(args.get("confirm"))
        if not task_id:
            return "错误：缺少 task_id。"
        if not confirm:
            tasks = {t["id"]: t for t in list_tasks()}
            t = tasks.get(task_id)
            if not t:
                return f"错误：未知任务 `{task_id}`。可用 id: {', '.join(tasks.keys())}"
            return (
                f"维护任务「{t['title']}」\n{t['description']}\n\n"
                f"用户明确同意后，请再次调用 run_maintenance_task(task_id={task_id!r}, confirm=true)。"
            )
        result = await run_task(task_id)
        if result.get("ok"):
            return result.get("output") or "（无输出）"
        return result.get("error") or result.get("output") or "任务失败"

    if name == "run_command":
        from tools.dev_tools import run_workspace_command

        command = str(args.get("command", "")).strip()
        confirm = bool(args.get("confirm"))
        text, _ok = await run_workspace_command(command, confirm=confirm)
        return text

    return execute_native_tool(name, args)





def execute_tool(name: str, arguments: dict[str, Any] | str) -> str:

    """同步入口（仅原生工具；MCP 请用 execute_tool_async）。"""

    parsed = _parse_args(arguments)

    if isinstance(parsed, str):

        return parsed

    if parse_qualified_name(name):

        return "错误：MCP 工具须走异步 execute_tool_async。"

    return execute_native_tool(name, parsed)


