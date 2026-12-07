# 对影 · 会话服务

这里是会话层，不是记忆引擎。记忆检索仍是仓库根目录的 Node 引擎（BM25 / MiniSearch）。本目录是 Python / FastAPI 服务：长对话的机械兜底、模型驱动压缩（状态感知 C1–C7），以及把检索接到根目录的 `engine/surface.mjs`。

不另带一份引擎，也不包含人格档案或真实对话。人设钩子在 `persona/HOOK.md`，默认关闭。即时通讯、改文件和跑命令也默认关闭。

## 运行

从克隆到跑通一次检索的完整步骤见 [`docs/enterprise-quickstart.md`](docs/enterprise-quickstart.md)。`session/` 还在未合并的拉取请求上时，克隆后要先检出那条分支；合入默认分支之后就不用了，说明里写了两种情况。

需要 Python 3.10+ 和 Node 18+（检索打开时才调用 Node）。

```bash
cd session
python -m venv .venv
. .venv/bin/activate
pip install -r requirements.txt
cp config.example.yaml config.yaml   # 可选；没有 config.yaml 时读 example
cp .env.example .env                 # 填 DEEPSEEK_API_KEY，不要提交
python server.py
```

浏览器打开本机会话端口（`config.example.yaml` 里默认是 8765）。默认是开发轨：接近预算时模型可以调用 `compress_dialog`，页面会采纳压缩结果并用 `carried_digest` 带回来。普通轨不压缩。

检索默认关闭。要接本仓库的示例记忆库，在 `config.yaml` 里写：

```yaml
memory:
  open_surface:
    enabled: true
    roots:
      - ../examples/partner-xiaolin
```

`script` 留空即使用仓库根目录的 `engine/surface.mjs`。

## 测试

在 `session/` 下执行，不要把这些用例混进根目录的 `npm test`：

```bash
cd session
python -m pytest
```

接通验收（不需要模型 Key）：`python scripts/check_engine.py`——确认会话层调到的是仓库根目录的 `engine/surface.mjs`，并用示例语料跑通一次检索。

根目录的 Node 测试仍然是 `npm test`。CI 里会话测试是单独的 `session (pytest)` 作业，同作业里也跑 `check_engine.py`。

规格在 `docs/specs/state-aware-compaction.md`。压缩质量样本在 `tests/fixtures/compaction_samples/`，每份都标了 `fictional: true`。量尺测试里有两条虚构的盘符切分/穿越用例，不是本机路径。

## 企业模块

- `tools/retrieval/`：本地 Markdown、逐字日志、工作区文件的 SQLite FTS。文件通道默认关，也不会去扫桌面。
- `tools/events/`：事件库。只去掉空摘要和完全重复，没有私人日志过滤。
- `tools/mcp/`：会话侧 MCP 客户端。预设指向仓库根目录的记忆引擎，记录之前要确认，不自动安装。
- `tools/im/`：可插拔渠道，默认关。QQ 只认环境变量，不带 SDK 和账号。
- `tools/dev_tools.py` 与 `toolbox_runner.py`：改文件、跑命令默认关。
- `agents/`、`memory/`、`safety/`、`api/`：进程内分发、空的记忆层、确认门、只从环境变量读密钥。
- `desktop/`：Tauri 壳，打开本机会话服务。没有图标，也没有写死本机目录。
- `static/manifest.json`：网页清单。

## 仍然没有

游戏、房间、人格文件、真实对话和日志、微调样本、模型附件、交接文档、私人关系或情绪路由、从某个人唤醒的模块、外部技能库同步、第二份检索引擎、绑定某一台机器的定时任务和远程组网说明。QQ 官方机器人 SDK 没有打进来。
