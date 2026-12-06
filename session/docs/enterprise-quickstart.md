# 企业用法：从克隆到跑通一次检索

这份说明只覆盖公开仓里的会话层（`session/`）和根目录检索引擎（`engine/surface.mjs`）怎么接起来用。会话层不另带引擎，所有检索都调用本仓库根目录的那一份。

## 0. 前置

| 需要的 | 用途 | 版本 |
|---|---|---|
| Node.js | 根目录检索引擎与根测试 | 18+（CI 覆盖 18/20/22） |
| Python | 会话服务 | 3.10+ |
| Rust + Tauri CLI | 只给可选桌面壳用，不装也能跑会话服务 | 见 `session/desktop/README.md` |

## 1. 克隆

`session/` 在合入默认分支之前，只在拉取请求 #31 的分支上。

未合入前，克隆之后要先检出这条分支：

```bash
git clone https://github.com/lingze818-maker/duiying-open.git
cd duiying-open
git fetch origin cursor/session-layer-a4a8
git checkout cursor/session-layer-a4a8
```

也可以把该拉取请求的头取下来再检出，不必叫这个分支名：

```bash
git fetch origin pull/31/head:pr-31
git checkout pr-31
```

合入 `main` 之后不要再做上面的检出。那时克隆默认分支就已经包含 `session/`。

## 2. 安装会话层

```bash
cd session
python -m venv .venv
# Linux / macOS
. .venv/bin/activate
# Windows (PowerShell)
# .venv\Scripts\Activate.ps1

pip install -r requirements.txt
```

## 3. 选一份配置

仓库带两份示例，选一份复制成 `config.yaml`（`config.yaml` 已被忽略，不进版本库）：

```bash
# 只想验证检索接通：不需要任何 API Key
cp config.retrieval-demo.yaml config.yaml

# 或者从全量示例起步（检索默认关，按需打开）
cp config.example.yaml config.yaml
```

`config.retrieval-demo.yaml` 做的事：打开 `memory.open_surface`，`roots` 指向仓库自带的示例语料 `examples/partner-xiaolin`，`script` 留空——于是会话层会用仓库根目录的 `engine/surface.mjs`，而不是 `session/` 里的第二份引擎。示例语料全是虚构的，可以直接提交、可以直接删。

要接自己的记忆库，把 `roots` 换成自己的 Markdown 目录；引擎参数见根目录 `docs/连接现有记忆库.md`。

## 4. 起会话服务

```bash
cd session
python server.py
```

服务读 `config.yaml`，浏览器打开配置里的本机端口即可（端口在 `config.example.yaml` 的 `server.port`）。默认是开发轨：接近预算时模型可以调用压缩工具，页面会采纳压缩结果。没有 API Key 时页面能打开、检索能跑，只是不会真的调用模型。

## 5. 跑通一次检索（不依赖模型）

不启动服务也能验证「会话层 → 本仓引擎」这条线：

```bash
cd session
python scripts/check_engine.py
```

它会检查三件事，全部通过打印 `PASS` 并以 0 退出：

1. 解析到的引擎脚本是仓库根目录的 `engine/surface.mjs`；
2. `session/` 里没有第二份引擎副本；
3. 拿示例语料跑一次真实检索，返回的摘要块里出现示例会议纪要的内容。

## 6. 跑通一次压缩（可选，需要模型 Key）

```bash
cp .env.example .env      # 填 DEEPSEEK_API_KEY；.env 不进版本库
```

在页面里连续对话，累计到提醒线附近，模型会自行决定是否调用 `compress_dialog`；采纳后摘要随下一次请求带回。压缩的规格在 `docs/specs/state-aware-compaction.md`，确定性部分有 pytest 覆盖（见第 8 节）。

## 7. 桌面壳（可选）

桌面壳只负责打开本机会话服务，不随服务自动启动。前置与启动方式见 `session/desktop/README.md`。仓库不提交 `node_modules/` 与 `src-tauri/target/` 等构建产物；图标需要自己准备。

## 8. 验收命令

```bash
# 会话层（在 session/ 下）
python -m pytest -q

# 接通验收（在 session/ 下，不需要模型 Key）
python scripts/check_engine.py

# 根目录引擎与协议（在仓库根目录）
npm test
node scripts/audit.mjs
```

四条都在 CI 里跑。会话层的 pytest 与根目录的 Node 测试是两套，互不替代。

## 边界

- 不引入第二份检索引擎，也不引入 `vendor/duiying-open-surface`。
- 示例配置与示例语料里没有真实客户材料、私人对话、本机绝对路径或真实密钥。
- 人格、陪伴路由、即时通讯默认关闭；桌面壳、工具执行与 MCP 都按需打开。
