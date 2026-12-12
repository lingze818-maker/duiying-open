# Changelog

本文件记录 duiying-open 每个版本的变更。版本号语义：主.次.补丁——
次版本号升格=引擎能力或接口变化，补丁=修复与文档。

## [Unreleased]

这里只留尚未合入 main 的变更。

- **能力现状页（扩展件，待合）**：`extensions/dashboard/`。只读本地页面，只接受 GET/HEAD。每次请求重读最新一轮；页面开着时大约每一秒再读一次，新一轮写进轮次目录后自己换上，不必人手刷新。数字全部解析自证据包，不另算；历史基线、来源未标明、占位版本、D4 只是说明材料——页面上分别写清。记忆可解释召回与商品编码 Top1/Top5 分开：没有这项记录时单独一行写「未测」或「未提供」，不拿编码表的数字来填，也不编一个记忆召回数。

- **企业检索页接通改错与删除**：`server/enterprise.mjs` 新增 `POST /api/memory`，页面每条命中下面有「这条写错了，改成…」「把这条删掉」「先别删，留着」三个入口，效果与 MCP 侧一致（改错默认只让旧条目沉默保留；明确说删才物理删除；只删不必再写正确内容；「先别删，留着」只撤出检索面）。内部直接调 `engine/ingest.mjs`，没有另写覆写或删文件的实现。写之前过该库的 `writers`（`canWrite`）：没有写权限、读不到该库、缺意图、缺目标、路径越界一律拒绝且不改库。审计记谁、何时、哪类动作、哪个库、旧文件是否被删，不记被改的原文也不记新写的内容。`/api/search` 的每条结果补 `lib`（库名，页面用它把「这条」交回写接口）。说明（使用说明、边界说明、操作手册、安装手册、接入契约）与测试一起对齐。

- **改错与删除按平时的话说**：人不必知道 `purge`、`correction`、`replaces` 这类参数名。接了 MCP 的前端里，说「这条写错了，改成……」就写入正确内容、写错的那条不再被提起（文件保留）；说「旧的删掉」才删除文件；说「把这条删掉」「不要这条了」可以直接删除，不必再交一篇正确内容（新增 `removal: true`，与 `replaces` 同给）；说「先别删，留着」只让它不再被提起。目标由模型从 `memory_surface` 的结果里取，没定位到唯一一条时停手。查多个库时，`memory_surface` 的每条结果改写库内的相对路径，下一行「库:」写它所在的库（此前是「库目录/相对路径」拼在一起，照着填会被当成绝对路径拒绝）；单库不变。`memory_ingest` 的工具说明、结果文本和报错按人的说法重写；`summary` 与 `channel` 不再列为 schema 必填（写新条目时仍由引擎校验）。CLI 加 `--removal`。人读说明（使用说明、边界说明、操作手册）与接入契约一起对齐。双保险与路径校验不变：意图与目标缺一个会拒绝且不改库，只认布尔 `true`；越界、绝对路径、跨根一律拒绝；人没明确说删时不物理删除；引擎不判断对错，也不代写摘要。

## [0.5.0-enterprise-preview]

`package.json` 为 `0.5.0-enterprise-preview`。这个预览号尚未另打新标签，本节不写发布日期。下面是 0.4.0 标签之后已经合入 main 的变更。CLI 文本引擎行、JSON 字段 `engine`（`duiying-open/0.5.0-enterprise-preview`）与 MCP `serverInfo.version` 仍从 `package.json` 读取。

### 2026-12-12 合入（性能基准与对接文档）

- **检索性能基准**：`scripts/bench.mjs` 现场生成虚构商品库（假品牌、假类目、假型号，不读真实数据），量「库规模 × 查询类型 × 联想扩散」的延迟，出中位／P95／最小／最大；只调 `search()`，不加缓存、不改排序。跑完自动删临时库（`--keep` 保留）；装了 `minisearch` 时 `--index` 另量索引模式，不装则明说退回全量扫描。`docs/企业运维.md` 补「检索性能基准（可选）」一节写清读法（单进程同步无缓存、吞吐 ≈ 1000 / 中位 × 进程数、库规模是最大变量）。本机 2000 条：带联想扩散约 3.0–3.2 秒、关扩散约 0.5–0.6 秒。
- **对接指南**：`docs/对接指南.md` 把评测闭环与知识闭环接成一条端到端路径——离线批处理（`import-q02` → `acceptance-dry-run` → 周报／指标／证据包）、在线对接（`/api/search` 诊断、`/api/memory` 审核）、可选的「对影自己检索」对比路径，以及产物与 D1–D4 的对应和上游需提供的五项清单。不新增代码，每条命令都是仓库里已有的脚本与接口。

### 2026-12-11 合入（评测闭环与知识闭环）

- **同物关系八类与错误关系沉默**：`relation_type` 受控八类（`exact`／`recode`／`temp_to_formal`／`pack_diff`／`variant_config`／`business_alt`／`wrong`／`obsolete`），`wrong`／`obsolete` 并入检索主路径既有的沉默集合——自己不上检索面，也不参与联想扩散、不把邻居带出。关系只写在 `knowledge` 条目上；关系目标的报错按「关系目标」说，不指向改错删除那套 `replaces`。`pack_diff` 要调用方确认包装可换算才计入同物命中，`business_alt` 单列统计。
- **审核状态机与批准快照**：`review_status` 五态（`draft`／`pending`／`approved`／`rejected`／`expired`），缺失视为 `approved` 以兼容现有条目；非 `approved` 的不进索引、不参与生产检索（索引全量与增量两处过滤，`applyMemoryState` 再滤一道）。迁移受控：任一状态可转 `pending`，`pending` 可转 `approved`／`rejected`，`expired` 是终态只能靠写新条目取代。审核只改 `review_status`／`reviewed_at`／`reviewed_by` 三个键，不记正文。`review: approve` 带 `snapshot: true` 时留一版批准快照（`knowledge-snapshots/`，版本递增、历史不删），快照头部写 `suppress` 与 `no_index`、不写 `entry_kind`——不上检索面、不进周报统计。`restoreSnapshot()` 可回到某一版，回滚前先给当前版本留一版，可逆。
- **知识候选四类**：`engine/knowledge.mjs` 从冻结的决策记录里提取品牌别名、品名同义词、同物异码、类目匹配规则；证据不足（同一对证据只出现一次且无人工确认）不产。`scripts/knowledge-candidates.mjs` 落成 `draft` 草稿，**按候选类型挂对应的键**：别名卡挂 `alias` + 同物关系、同物异码挂 `recode`、类目规则挂 `category`（`category_tendency` 倾向卡）；目标不在库里就不写关系、正文写明原因。可 `--types`／`--min-cases`／`--limit` 先挑一批写。
- **召回诊断**：`search()` 结果追加 `source_rank`（各通道内部原始名次）与 `in_pool`，只读、不影响打分与顺序。`runDoctor(roots, exclude, { failures })` 多一类 `attribution_gap` 归因（`miss_all_channels`／`ranked_below_cut`／`in_pool_not_ranked`／`insufficient_evidence`），`scripts/recall-diagnose.mjs` 出归因表。
- **周报**：`scripts/weekly-report.mjs` 一次组装五段（评测双口径、失败分层、知识审核进度与关系盘点、体检计数与归因、逐例差异），只做组装不另算；同一批输入两次渲染逐字节一致。
- **企业页审核入口**：`/api/memory` 的意图加 `approve`／`reject`／`pending`，内部仍只调 `ingest()` 的 review；审计记 `knowledge-review` 与前后状态。页面只对 `entry_kind: knowledge` 的条目显示审核入口。
- **别名卡**：知识条目新增 `alias`（逗号分隔的叫法）。一张 `approved`、带同物类关系、带别名的 `knowledge` 条目是别名卡；检索词命中别名时只给关系目标定向加分到本轮第一，别名**不进查询词**，其他条目相对次序不变；一次最多取覆盖度前三张卡；结果带 `via_alias`。没有卡或没命中时分数与顺序逐位不变。
- **栏目与规则卡**：`engine/columns.mjs` 读 `knowledge-columns.json` 校验栏目（缺补充人／审核人、重名、模板不认识、引用未登记的人或组，一次列全）；人沿用 authz 的 `users`／`groups`。规则卡五类：`brand_pinned`／`model_lock`／`low_confidence_refuse`／`require_exact_code`／`category_tendency`，可带 `rule_args`（`k=v;k=v`）与 `applies_to` 适用范围；`ruleApplies()` 逐项比对，场景缺维度即不适用。**倾向不是约束**：`category_tendency` 只由 `tendencyFor()` 查，不进违规判定。`scripts/knowledge-columns.mjs` 提供 `--check`／`--backfill`／`--mpm`（MPM 匹配失败写成可查可审的 draft 异常记录）。
- **对影构件指标**：`scripts/metrics-report.mjs` 出 14 条指标（召回 S1–S4、采信 K1–K2、时效 T1–T2、勘误 W1–W2、闭环 L1–L2、工程 E1–E2），召回组直接取 `evaluate()`、闭环取 `scanKnowledge()`、权限取 `resolveUserLibs()`。缺数据标 `no-data` 并写明缺什么，不拿 0 冒充达标；有未达标项退出码 1。`--strata` 可按调用方给的分组拆开算召回（仓内不认业务字段名）；未分组单列、幽灵用例号给提示。
- **决策记录的形状与校验**：`engine/decision-rules.mjs` 定 R1–R13（R11 留空——「理由是否成立」属判断类，脚本不假装能查）；`scripts/decision-lint.mjs` 文件级检查，`evals/decision-writing/` 10 个用例（2 正 8 反）。`runDoctor` 对 `event: decision` 的条目跑同一份规则，库里没有决策条目时返回值逐字段不变。
- **接交接包导入**：`scripts/import-q02.mjs` 支持直读交接包 SQLite（Node 内置 `node:sqlite`，22.5+，不引 npm 依赖）或导出 JSON；生成真值根／跑批／决策／版本四件，直接喂现有评测器。规模核对 `--expect-cases`／`--expect-strict` 对不上报错、不悄悄改分母；`--groups` 分组成对统计。**采购选码只认 `actual_top1_code`**，没有它时 `confirmed` 必为 false、来源标 `baseline`，两者都没有的不写决策记录；不给 `--version` 不构造版本。
- **交付证据包**：`scripts/delivery-pack.mjs` 一条命令出六个文件（00-README 四条基准状态、D1 任务贯通、D2 回归表、D3 裁定记录、D4 栏目说明、metrics）。缺口写在封面上，不把骨架写成完成。D1 只有拿到生产工作流 ID **且** 版本四段都非占位才标完成；决策行标注来源（采购实际选码／历史基线不是采购确认）。D3 按 `event: knowledge_candidate` 区分既有知识卡与候选草稿，追溯汇总分开统计。D4 补类目特殊栏目的数据来源与审核责任，开头标明「说明材料，不代表管理人已说明」。
- **时间戳按本地时区**：文件名日期、`ingested_at`、审核痕、快照时间统一按 `Asia/Shanghai`；带时区的 ISO 换算、不带时区视为本地、没给取当前。时区只写在一处常量。
- **决策与栏目演练**：`scripts/decision-drill.mjs` 五步（候选→草稿→审核→状态→可检索），`scripts/column-drill.mjs` 六步（配置校验→归属→批准快照→回滚→回填→异常可查）；两者都会写库，脚本头与报告都写明「必须对隔离根跑」。
- **企业运维文档**：`docs/企业运维.md`（服务配置、权限与审计、数据布局、回归四道、指标、排障）；本机操作不重复，链到 `docs/操作手册.md`。

### 扩展件（可选，不装不影响核心）

- **压缩构件**：`extensions/compress/`。按信息类型分级压缩——约束层（决定／影响面／可逆性）一字不动并自检 `constraintIntact`，索引层完整保留，证据层留首句，叙述层压成一句；没有六段结构的条目只做截断，不抽关键词。MCP 软注册：装了多一个 `memory_compress`，不装/删掉仍是原来的四工具。`persist: true` 时用 `ingest` 写一条新条目（`event: compressed` + `derived_from` 指回原文），原文逐字节不动。零依赖、不调模型、不参与排序。

- **勘误覆写**：`memory_ingest` 只有同时给出 `correction: true` 和 `replaces`（同一语料根内的相对 `.md`）才覆写。两个都不给，仍是只追加。只给其中一个会拒绝，并且不改库。可选 `purge: true` 才删除旧文件；默认把旧条目放进沉默（`suppress: true`，并写上 `no_index`、`superseded_by`、`corrected_at`），文件留着。新条目带 `corrects`。引擎不判断对错，也不代写摘要。该根已有词法或向量索引时，同一次写入里更新。CLI 为 `node engine/ingest.mjs --correction --replaces <相对路径>`，要删除再加 `--purge`。
- **会话层**：`session/` 是单独的 Python 服务，已经在默认分支上。它做长对话的机械兜底和模型驱动压缩（状态感知 C1–C7），检索调用本仓库的 `engine/surface.mjs`，不另带一份引擎。人格档案、真实对话、即时通讯、改文件和跑命令都不在默认打开的路径上。样本是虚构的。测试在 `session/` 里用 pytest，不进 `npm test`。用法见 `session/docs/enterprise-quickstart.md`。
- **会话归档接通 MCP 与企业检索服务**：已有的 `engine/session-archive.mjs` 可经 MCP 工具 `session_archive` 调用，`action` 为 `append` / `compress` / `search` / `view` / `read` / `list`。企业服务同一组动作走 `POST /api/session`，读写仍过现有分库权限；检索页没有新界面。摘要由调用方写好，引擎不代写，也不把原文送进 Markdown 记忆根或外部接口。归档默认在授权根的 `.duiying/sessions`。同一会话若先追加再压缩，有效视图只留摘要和其后的新消息，原文仍可检索。`npm test` 与 CI 的零依赖、MiniSearch 两条作业都会跑这些测试。
- **可选导入**：`engine/importer.mjs` 与 `scripts/import-docs.mjs`。`.md` / `.markdown` / `.txt` 直接导入。`.docx` 需要本机另装 `mammoth`，`.xlsx` / `.xls` 需要另装 `xlsx`；这两个包不在 `package.json` 的依赖里，未安装则跳过该文件并记录原因。PDF 与 WPS 仍未实现，扫描不会收入。这与目录适配器的 `markdownConverter`（仍为 `null`）是两条路。
- **分库权限、审计与企业检索服务**：`engine/authz.mjs` 在检索前把身份收成授权根，未授权的库不进检索。`engine/audit.mjs` 记谁、何时、检索词，不记命中正文。`server/enterprise.mjs` 是本机 HTTP 检索页（默认端口 8766）。`deploy/install.bat` 与 `docs/安装手册.md` 是内网安装说明。
- **MCP 可选向量候选**：`vectorCandidateSource` 接到已有的本地向量索引和 embedding 路径。某个授权根已有 `.duiying/vectors`，且本机另装了可选包并成功加载编码器时，`memory_surface` 把向量近邻并进词面候选；沉默、取代和门控仍然生效。缺索引、未装依赖、校验失败或嵌入失败时不报错，结果与纯词面一致。默认安装不新增依赖，仓库不附带模型权重。已有索引时，`memory_ingest` 和公司同步按内容哈希补差。`markdownConverter` 仍为 `null`，目录同步不转换源文件。PDF 与 WPS 仍未实现。Word 与 Excel 的可选导入见上面的导入器一条。这一版不接入 sqlite-vec。说明见 `docs/可选向量.md`。
- **本地向量库与可选嵌入**：`engine/vector-store.mjs` 用每个索引目录里的 `vectors.bin` 与 `vectors.meta.json` 做暴力余弦。嵌入走可选的 `@huggingface/transformers`，不写进默认依赖。`search()` 有向量候选时与词面融合；依赖、索引或模型不可用时结果与纯词面一致。
- **增量词法索引（可选）**：每个授权根一份 `.duiying/lexical.json`。可选包 `minisearch` 只做候选召回，沿用中文 bigram 与同义词表，不用它的英文词干，也不用它的分数做最终排序。时间先验、联想、沉默、取代、单字回退、词面重排和门控仍在原引擎。缺索引、索引损坏或未安装该包时走全量扫描。`--reindex` 建立或增量更新；`memory_ingest` 与公司同步在索引已存在时顺带更新。词法索引这一条本身不打开向量；向量行为见上面的 MCP 可选向量一条。
- **企业冻结集**：`evals/frozen/2026-11-23/`，夹具是虚构的。词面基线写在该目录的说明里。其中语义两条在没配向量时允许零召回。
- **MCP 插件目录**：通用粘贴稿 `mcp/client.mcp.json`（`command` / `args` / `DUIYING_ROOTS` 占位符）。引擎随插件目录一起复制，不必用 Git，也没有安装程序。不绑定某一个前端。`DUIYING_HOOK_SYNC` 仍默认关。
- **本机目录适配器** `directory`：沿用 `list` / `fetch` / `toNote` / `sync`，把一个本地目录里已经是 Markdown 的文件增量拉进授权根，不改、不删源文件。同步失败不挡住上浮。`markdownConverter` 保持 `null`，非 Markdown 跳过。PDF 与 WPS 仍未实现。Word 与 Excel 不走这里。
- **人读文档**：`docs/边界说明.md`、`docs/使用说明.md`、`docs/操作手册.md`，以及接入契约、安装手册、两份 README。说明按现行代码把目录同步和可选的 Word/Excel 导入分成两条路，并写上勘误覆写。PDF 与 WPS 仍未实现。
- **验收跑法**：`scripts/acceptance-dry-run.mjs` 对一份本地题单记录命中文件或「没有命中」。题库不进仓库。Layer 1 仍可替换。未配置向量时，向量候选为空，检索与词面一致。

## [0.4.0] — 2026-11-22

v0.3.0 标签（`a8ccca0`）之后合入 main 的变更。`package.json` 为 0.4.0。CLI 文本引擎行（`v0.4.0`）、JSON 字段 `engine`（`duiying-open/0.4.0`）与 MCP `serverInfo.version` 同号，均从 `package.json` 读取。默认检索与上浮门控不变。

- **单字回退**：CJK bigram 加上同义词扩展仍然零命中时，按单字再匹配一轮。每个命中的字 ×0.15（再乘时间先验），结果注明「按单字近似匹配」。关键词至少一半的字要出现——两字近形共享一字就能回来，更长的字符串不会因为撞上一个字就浮出。词面或同义词已经有分时不跑这一轮，排序和附注都不变。「头疼 → 头痛」仍走同义词表；「开心 / 快乐」这种完全异字对不上。
- **冻结评测集**：`evals/frozen/2026-11-22/`，34 条虚构查询。记录的词面基线是单字回退之前的 main `c02a887`（v0.3.0）：33 条通过，S3「快乐」预期找不到 `qinglan/心情备忘.md`。该目录不改引擎。
- **公司系统拉取**：通用 `list` / `fetch` / `toNote` / `sync`，把文档拉进已授权的根，不回写公司系统，也不改 `engine/`。`hooks/company-sync.mjs` 给定时任务、CI，或上浮前使用。`hooks/user-prompt-surface.mjs` 仅在 `DUIYING_HOOK_SYNC=1` 时先同步，默认关。内置 `fixture` 使用虚构夹具 `fixtures/company-source`。
- **外部审库修复（首次异源校核，PR #10 / #11 合并时生效）**：`parseFrontmatter` 支持多行 YAML 列表——此前 `suppress_when` 换行写法（`- 家事`）被静默跳过，沉默条目照常浮出（隐私级）。`ingest` 的 summary 含换行时标题压成空格+告警，不再撑破标题行。时间先验对未来日期（`days < 0`）不再加权——先验只奖「已经发生的近期」。doctor 对 `superseded_by` 写文件名（子目录场景）回退同根 basename 唯一匹配，同根歧义仍报坏链并提示写相对路径。以上由外部审阅者实证发现（含 /tmp 沙盒复现），测试 +4，84/84→86/86。
- **文档**：新增 `docs/notes/同义词检索评估-2026-11-09.md`（2026-11-09 同义词检索预研笔记，原文保留）。接入契约补「公司系统适配」。

## [0.3.0] — 2026-11-01

已合入 main 的 #4–#8。`package.json`、MCP `serverInfo.version`、JSON 字段 `engine`（`duiying-open/0.3.0`）和文本引擎行（`v0.3.0`）同号，后两者从 `package.json` 读取。

- **只问时间、按条取代、钩子命中行**：查询里只有时间词（如单独的「最近」）时，按记忆发生日返回最近的笔记，不再是空结果；「最近的部署」这类带词面锚点的查询仍走原来的检索。一篇笔记分成多条决定、又标了整篇 `superseded_by` 时，只有继任篇重述过的那一条才降权并附注「已被取代」；没被重述的事实（示例库里的 SQLite / 手写 SQL）保持原分，也不误标。层级二钩子把中文整句切成实词，注入的线索带上与关键词检索相同的命中行。没有新的运行时依赖。自动上浮门控仍会拦住光秃的「最近」。
- **上浮门控与词面重排**：自动注入（钩子默认开；MCP 在 `gate: true` 或 `DUIYING_GATE=1` 时）对问候、纯情绪、没有话题的短句，以及同一进程里刚浮过的同一句，直接零条、不检索。手敲 `surface.mjs` 默认不门控，`--gate` / `--no-gate` 可切换。多条命中默认按 token 重合和子串加分微调顺序（`--no-rerank` 关闭），分数仍是融合分的量级。不引入模型。陪伴场景的情绪安抚、关系拦截和私有档案不在这个仓库里。
- **记忆日期**：可选 frontmatter `date: YYYY-MM-DD`。有合法值时，时间先验、时间优先模式、近重复留新、以及结果 `date` 都用这一天；没有或不是真实日历日则退回 mtime 的本地日历日。不改写原文。doctor 在正文有 `YYYY-MM-DD` 但没有 `date` 字段（或字段非法）时提示，由人决定是否补。
- **多根身份**：重复 `--root` 时，同名相对路径不再串库。多根结果带 `root`，`path` 与 `links` 相对该根；`superseded_by` 附注和近重复降噪只在同一个根内比较。doctor 的 `file` 在多根时带上根目录。
- **检索与契约对齐**：近重复降噪改回与 doctor 相同的重合度（修复“更短的文档被当成 100% 重复丢掉”），并且只留较新的一条；`total` 按降噪后计数。`superseded_by` 指向缺失文件时不再附注。frontmatter `title` 会覆盖 `#` 标题。`suppress_when` 按“查询里含这个词”生效，`suppress: true` 忽略大小写。沉默条目不再参与联想，也不出现在 `links`。没有 frontmatter `date` 时，结果日期用 mtime 的本地日历日。词面命中排在纯联想前面。`--detail` 按字面量摘录。名为 `surface.md` 的笔记会正常被检索。
- **写入 / MCP / 钩子**：POSIX 上把 `D:/` 视为绝对路径；`source_path` 里的换行不会撑破 frontmatter。MCP 无命中时仍返回时间锚，`root` 可以是字符串。`--json --out` 会把 JSON 写入文件。钩子不再内置私有目录名作为默认排除。
- **工程**：`npm test` 与 CI 纳入 `tests/search.test.mjs` 和 `engine/ingest.test.js`，写入协议测试不再被漏跑。
- **二次审阅**：结果 `score` 的契约注释改成「词面组优先，同组内再比分数」。读文件时去掉 UTF-8 BOM，避免只有 `#` 标题的笔记路标退回文件名。参数速查补上已有的 `--out` 与 `--exclude`。
- **演示**：`docs/assets/demo-surface.gif` 与 README 快速开始样例改为当前 CLI 对 `examples/partner-xiaolin` 查询「部署,回滚」的实跑。引擎行含词面重排，展示 top 3，沉默篇不出现在关联里。

- **目录排除**：CLI/检索 `--exclude <目录名>`（可重复）+ MCP `DUIYING_EXCLUDE` 环境变量
  与工具级 exclude 参数——蒸馏/工作区类结构性语料不再污染检索面（10-12 真实语料
  体检实证 97→6 项警示）。

- **时间锚合并进上浮**：`search` 结果自带 `time`（日期/星期/时段/时刻），
  CLI 文本首行与 MCP 输出同步携带——agent 一次调用同时获得"现在几点"与
  "相关记忆"，省掉单独查时间的一轮上下文注入（2026-10-14 产品讨论定）。

## [0.2.0] — 首个公开版（发布日期以实际为准）

首个公开发布：纯本地、零依赖的记忆上浮引擎，人机搭档记忆库。

### 引擎（engine/）

- **BM25 + 专名短语融合检索**：中文按字符 bigram 无需分词器；关键词整串命中
  文件名/标题单独计强分；两路 max 归一加权融合（多信号融合检索）
- **时间先验**：近 30/90 天记忆温和加权；查询含"最近/上周/去年"等时间词
  自动切时间优先模式
- **联想上浮（浮一带二）**：语料两两 token 重合度自动建 see-also 链（每篇
  top-3 邻居），命中分数沿链 50% 分发扩散两轮——"提到 A 想起 B"的机制化
  （联想建链+分数扩散）
- **取代而非删除**：frontmatter `superseded_by` 标记的旧条目降权保留并附注
  指向新条目（事实有效期机制）
- **沉默列表**：`suppress: true` 整篇沉默 / `suppress_when: [词]` 条件沉默——
  浮不上来 ≠ 删掉，文件原样保留
- **路标式注入**：一行一条线索（日期/标题/出处/相关度/联想邻居），
  相同 token 预算装下三倍记忆量
- **"勿主动提及"措辞**：结果自带注入建议——记忆应在言谈中自然流露，
  不做背档案机器

### 接口（四条接入路）

- **CLI**：`node engine/surface.mjs "关键词" --root <库>`（--json/--detail/
  --no-links/--limit/--out/--doctor）
- **MCP server**：`node mcp/server.mjs` stdio 服务，宿主配置一行获得
  `memory_surface` / `memory_doctor` 工具（zcode / claude 系实测通过）
- **Node 内嵌**：`engine/lib.mjs` 纯函数层（tokenize/bm25/建链/扩散/状态机）
- **doctor 体检**：坏链 / 近重复（重合度≥75%）/ 标题质量 / 沉默清单，
  只报不修

### 工程化

- 21 个单元+端到端测试（node:test，零依赖）
- CI：node 18/20/22 矩阵（引擎测试+CLI JSON 契约断言+MCP 协议三步断言）
  + 脱敏门禁（15 类禁忌模式零命中）
- 双语 README（中文为主）+ 设计背景文档 + 接入契约
- 示例语料（examples/partner-xiaolin，完全虚构）

### 设计哲学

**只浮线索，不替记忆。** 检索结果不改写、不删除、不裁决任何记忆——
记忆原文神圣，智能放在检索层。（详见 README「哲学」节。）
