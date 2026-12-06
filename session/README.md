# 对影 · 会话服务

这里是会话层，不是记忆引擎。记忆检索仍是仓库根目录的 Node 引擎（BM25 / MiniSearch）。本目录是 Python / FastAPI 服务：长对话的机械兜底、模型驱动压缩（状态感知 C1–C7），以及把检索接到根目录的 `engine/surface.mjs`。

不另带一份引擎，不包含人格档案、真实对话、游戏、房间或桌面壳。人设钩子在 `persona/HOOK.md`，默认关闭。

## 运行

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

根目录的 Node 测试仍然是 `npm test`。CI 里会话测试是单独的 `session (pytest)` 作业。

规格在 `docs/specs/state-aware-compaction.md`。压缩质量样本在 `tests/fixtures/compaction_samples/`，每份都标了 `fictional: true`。量尺测试里有两条虚构的盘符切分/穿越用例，不是本机路径。

## 这批没有带上的

- 即时通讯、桌面（Tauri）、游戏、房间
- 私人记忆、真实日志、微调样本、模型附件
- 第二份检索引擎
- 人格文件；只留禁用的空钩子
