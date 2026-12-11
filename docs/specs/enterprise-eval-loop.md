# 企业评测与知识闭环（对影 · 规格 v0.1）

> 状态：草案（2026-12-07）。来源：某企业「物料推荐工作流升级」需求文档的 4.1 / 4.8 / 4.12 / 4.14 / 4.15 与配套口径说明（客户名与真实数据不入库，仓库内只保留抽象后的条款）。
> **定框**：这份需求即对影的开发目标——本规格描述「对影要补成什么样」，不是给某一家做适配层。做出来的能力必须与具体客户的字段解耦，客户数据只用于验证与调参。
> SDD 约定：先本规格、后代码；每条验收条款对应一个测试名；PR 描述链接本文件。

## 一、目标

对影现有能力已覆盖「检索、沉默/取代、门控、体检、审计、分库权限、企业页改错删除」。本规格补齐三块，使对影能承担 PRD 的评测、知识成长与召回诊断：

1. **可复现评测**：给定一批用例与真值，跑出编码／同物双口径的 Top1/Top5、有效覆盖与四态分布，且**运行侧读不到真值**。
2. **知识闭环**：从「AI 候选 → 采购最终选码 → 改码」自动生成四类知识草稿，经审核状态生效，可回滚、可审计。
3. **召回可归因**：检索结果带来源证据，能把失败分成「某路未召回／进池但排名丢失／都未进池」。

**非目标**：不重写 ES／Milvus／外部工作流；不做报价就绪；不做 PDF/WPS 转换；不引入数据库或新依赖。

## 二、接口契约

### 2.1 数据：运行根与真值根分家

- 两套授权根，机器上物理分开：
  - **运行根**：正常工作流可见的记忆条目。
  - **真值根**：评测真值，只由评测身份读取。
- 沿用现有 `.md` + frontmatter 存储，不新建表、不新建库。
- `engine/authz.mjs` 增加真值根判定：`libs.<name>.truth: true` 标记真值库，`users.<id>.evaluator: true` 标记评测身份；真值库只进评测身份的可读集（`readers: ["*"]` 也不放给运行时），运行身份一律解析不到。
- **误配即拒绝**：真值根出现在运行根列表里时，检索与评测都直接报错，不静默降级。

### 2.2 条目 frontmatter 扩展（沿用现有解析器）

在现有键（`title`/`date`/`suppress`/`suppress_when`/`superseded_by`/`no_index`/`corrects`/`corrected_at`/`ingested_at`）之外新增受控键，全部为单行 `key: value`（与零依赖 YAML 子集兼容）：

| 键 | 取值 | 用途 |
|---|---|---|
| `entry_kind` | `memory`（缺省）／`product`／`knowledge`／`truth` | 区分条目性质；`truth` 只允许出现在真值根 |
| `review_status` | `draft`／`pending`／`approved`／`rejected`／`expired` | 知识条目生命周期；非 `approved` 不参与生产检索 |
| `relation_type` | 八类受控取值：`exact` 完全同物／`recode` 新旧编码／`temp_to_formal` 临时代码转正／`pack_diff` 包装差异／`variant_config` 同型号不同配置／`business_alt` 业务可替代／`wrong` 错误关系／`obsolete` 已失效 | 经 `ingest()` 写入，清单外的值拒绝。哪几类算同物命中见下面的计入规则 |
| `relation_target` | 同根相对路径，指向库里已有的一篇 `.md` | 与 `relation_type` 配对。关系只写在 `knowledge` 条目上；带了关系而没写性质时缺省 `knowledge` |
| `alias` | 逗号分隔的一个或多个叫法 | 别名卡用：检索词命中别名时，给 `relation_target` 那条加分。必须与同物类关系（`exact`／`recode`／`temp_to_formal`）成对，写了别名没给关系就拒绝 |
| `match_level` | `exact`／`compatible`／`similar`／`conflict`／`unknown` | 三态约束的落地字段 |
| `source_channel` | 自由短标识 | 候选来源（`es`／`vector`／`history`／`manual`…），仅诊断用 |
| `input_quality` | 逗号分隔标签 | 输入缺失/错位标记（如 `missing_brand`） |

**哪几类算同物命中**（`engine/lib.mjs` 的 `isSameItemRelation`）：默认计入的是 `exact`／`recode`／`temp_to_formal`；`pack_diff` 要调用方确认包装单位可等价换算才计入；`variant_config` 与 `business_alt` 不计入，业务可替代单列统计；`wrong` 与 `obsolete` 一律不算。

规则：
- `review_status` 缺失视为 `approved`（兼容现有条目）；显式写 `draft`/`pending`/`rejected`/`expired` 时不参与生产检索（与 `no_index` 同效，但语义不同：`no_index` 是撤出索引，`review_status` 是未生效）。
- `relation_type: wrong`／`obsolete` 不得参与召回、排序或判分：自己不上检索面，也不参与联想扩散、不把邻居带出。做法是并入检索主路径既有的沉默集合，与沉默条目同等对待。
- 键与值都走现有 `parseFrontmatter`；未闭合头部按现有规则整体失效。
- **时间戳一律北京时间**（`Asia/Shanghai`）：文件名日期、`ingested_at`、`reviewed_at`、`corrected_at`、快照的 `snapshot_at` 都按本地时间写。调用方给带时区的 ISO 时换算成本地；给不带时区的字符串时视为本地时间原样取。以后扩到国际业务，只改 `engine/ingest.mjs` 里的 `TZ` 一处。
- **别名卡生效规则**（`engine/lib.mjs` 的 `aliasCardOf`，`engine/core.mjs` 的 `expandByAliases`）：一张 `entry_kind: knowledge`、`review_status: approved`、带同物类关系、带 `alias` 的条目才算别名卡。检索词命中别名时，只给关系目标那一条定向加分到本轮第一，别名本身不进查询词、其他条目的相对次序不变；一次检索最多取覆盖度最高的三张卡；头部超过 4KB 的条目不作别名卡。被带出来的结果带 `via_alias`（那张卡的相对路径）。

### 2.3 评测：扩展 `scripts/acceptance-dry-run.mjs`（不新建服务）

真值条目（真值根里的一夹 `.md`）的 frontmatter 写在单行 `key: value` 里。一份合格用例与一份剔除用例：

```markdown
---
entry_kind: truth
case_id: 用例编号
truth_code: 真值主码
same_item: 码A, 码B
pack_diff: 码C
business_alt: 码D
input: 这条用例问的是什么，一句话
---
```

```markdown
---
entry_kind: truth
case_id: 另一个用例编号
truth_code: 真值主码
strict_eligible: false
exclusion_reason: truth_conflict
---
```

| 键 | 必填 | 取值 | 用途 |
|---|---|---|---|
| `entry_kind` | 是 | 固定 `truth` | 真值根里出现别的性质直接报错 |
| `case_id` | 是 | 用例编号，根内唯一 | 与跑批的 `case_id` 对上 |
| `truth_code` | 是 | 一个码 | 真值主码；写多个报错，其余同物码写到 `same_item` |
| `strict_eligible` | 否 | `true`（缺省）／`false` | `false` 时从严格口径分母剔除 |
| `exclusion_reason` | 否 | `truth_conflict`／`duplicate_case` | 只在 `strict_eligible: false` 时写。别的原因不写这个键，这条记到「其它剔除」 |
| `same_item` | 否 | 逗号分隔的码 | 已生效同物，计入同物口径 |
| `pack_diff` | 否 | 逗号分隔的码 | 包装差异，调用方确认单位可等价换算后才写，计入同物口径 |
| `business_alt` | 否 | 逗号分隔的码 | 业务可替代，单列统计，不计入同物 |
| `input` | 否 | 一句话 | 输入摘要，进逐例差异表 |

写法约定：

- 现有 `parseFrontmatter` **不剥行内注释**，值后面不能再跟 `# 说明`，否则说明会被当成值的一部分。受控字段取值不对、码里夹空白，都直接报错，不猜着读。
- 码列表有三种等价写法：逗号分隔、`[码A, 码B]`、多行 `- 码`。
- 码的比较区分大小写。只有大小写对得上的不算命中，差异原因记「编码大小写不一致」。

跑批文件：`{ "runs": [ { "case_id", "candidates": ["码1", "码2", …], "state"? } ] }`；`state` 缺省按候选是否为空推断，所以降级与系统失败要调用方显式声明。

现有签名 `runAcceptance({ root, questions, limit })` 保留，新增可选入参与返回字段：

```js
runAcceptance({
  root,                 // 题单模式必需：运行根
  questions,            // 现有题单，保持兼容
  truthRoot,            // 评测模式必需：真值根
  runs,                 // 评测模式必需：跑批结果，{ runs: [...] } 或直接给数组
  version,              // 评测模式必需：{ workflow, knowledge, product, run_at }
  limit = 10,
})
```

给了 `truthRoot` 或 `runs` 就走评测模式，这时不看 `root` 与 `questions`；评测对象是跑批里的冻结输出，脚本不自己去跑检索。

评测模式的返回（与题单模式的 `ok/total/passed/failed/items` 是两套字段）：

```js
{
  mode: "evaluation",
  ok,                   // 没有系统失败才为真
  version, total,
  metrics: {
    code:         { top1: {hit,total}, top5: {hit,total} },
    same_item:    { top1: {hit,total}, top5: {hit,total} },
    business_alt: { top1: {hit,total}, top5: {hit,total} },   // 单列，不计入同物；分母与另两口径相同
    coverage:     { with_candidates, total },
    states:       { success_with_candidates, success_no_reliable, degraded, system_failed },
    exclusions:   { truth_conflict, not_strict_eligible, duplicate_case },   // 三项互斥，之和恒等于剔除总数
  },
  orphan_runs,          // 跑批里有、真值里没有的 case_id，不参与计算
  rows,                 // 每例一行，字段见 evaluate 的返回
}
```

`rows` 每行的 `diff_reason`：编码命中的行是 `null`；没中的行是 `同物命中、编码不同`／`业务可替代命中（不计入同物）`／`进池排丢`／`未进池`／`编码大小写不一致`／`降级返回`／`无可靠推荐`／`系统失败`；被剔除的行写剔除原因。

判定规则：
- **编码口径**：真值主码出现在 Top1／Top5 即命中。排名在完整候选里算，表里只展示前五个。
- **同物口径**：Top5 中任一条与真值主码存在已生效同物关系（`exact`／`recode`／`temp_to_formal`；`pack_diff` 仅在包装单位可等价换算时计入）即命中。评测时这些关系取自真值条目的 `same_item` 与 `pack_diff`。业务可替代单列统计，不计入同物。
- **覆盖率**：`states.success_with_candidates / total`；`system_failed` 与 `degraded` 单列，不并入拒答。
- **状态与命中**：降级返回的候选照常算命中，降级记在状态列；系统失败时不信候选，带了候选也不算命中。
- **分母**：`strict_eligible: false` 的用例（真值冲突、重复用例、其它）从严格口径分母中剔除并按原因计数。
- **无版本拒绝出数**：缺 `version` 时做双口径评测直接报错。
- **逐例差异表**：每例一行，含用例 id、输入摘要、状态、Top5 编码、真值、编码命中、同物命中、业务替代、差异原因；行数等于用例数。

### 2.4 知识闭环

- **生成**：`runDoctor(roots, exclude, { decisions })` 增加一类报告 `knowledge_candidate`。输入是决策记录：「AI Top5 + 采购最终选码 + 改码记录」；产出四类候选：品牌别名、品名同义词、同物异码、类目匹配规则。每条候选带：原始需求引用、Top5、最终选码、商品事实对比、出现次数、影响面。**只产候选，不直接入库**；证据不足（同一对词只出现一次且无人工确认）不产。提取本身是纯函数（`engine/knowledge.mjs` 的 `extractKnowledgeCandidates`），不读库、不写库；不给 `decisions` 时 `runDoctor` 的返回与原来逐字段一致。

  决策记录（`{ "decisions": [ … ] }`，一条一例）：

  ```js
  {
    case_id: "用例编号",
    input: { brand, name, category },          // 输入解析出的字段
    candidates: ["码1", "码2", …],              // AI Top5
    selected: "最终选码",
    selected_facts: { brand, name, category }, // 最终选码的商品事实
    corrected_from: "改码前的码",               // 可选：改码记录
    confirmed: true,                           // 可选：人工确认过
  }
  ```

  四类的判定：品牌别名＝输入品牌与最终商品品牌不同；品名同义词＝输入品名与最终品名归一后仍不同（全角半角、空白、大小写先归一）；同物异码＝改码来源（没有就用 AI 首选）与最终选码不同；类目规则＝同一类目下 ≥2 例都选了同一品牌，且不都是输入里就明确要那个品牌。同一对证据按 `(类型, from→to)` 合并计数。
- **落盘**：`scripts/knowledge-candidates.mjs --root … --decisions …` 调上面的提取，经现有 `ingest()` 写成 `entry_kind: knowledge`、`review_status: draft` 的草稿条目；正文保存证据表与影响面。**落盘按候选类型挂对应的键**：品名同义词／品牌别名挂 `alias` + `relation_type: exact` + 目标商品条目，同物异码挂 `relation_type: recode` + 目标商品条目，类目规则挂 `category`。目标商品不在库里时不硬造关系，正文写明「暂未挂上目标：原因」，草稿照写。可用 `--types`／`--min-cases`／`--limit` 先挑一批写，避免一次灌一百条低价值草稿。`--dry-run` 只打印候选（含是否挂上目标），不写库。
- **审核**：`ingest()` 的审核动作（MCP `memory_ingest` 的 `review` 参数）：人明确说「这条可以了」→`approve`；「这条否掉」→`reject`；「先别用」→`pending`。三种都要给 `replaces` 指向那一条。审核只改 `review_status` 与审核痕，不写新条目、不改正文；与改错、删除互斥（同给即拒绝）。

  状态迁移有规矩（`engine/lib.mjs` 的 `canTransitionReview`）：

  | 从 | 可以到 |
  |---|---|
  | `draft` | `pending`／`approved`／`rejected` |
  | `pending` | `approved`／`rejected` |
  | `approved` | `rejected`／`expired` |
  | `rejected` | `pending`／`approved`（人改主意可以重审） |
  | `expired` | 终态，不能改回来；回滚靠写新条目取代 |

  同状态重复审核幂等（照常更新审核痕，不算错）。状态值与迁移都受控，非法时拒绝且不改文件。
- **生效与回滚**：`approved` 即生效；非 `approved` 的条目**不进索引、也不参与生产检索**（`isUnapproved` 在索引全量与增量两处过滤，`applyMemoryState` 再滤一道），通过后重建索引即被提起。回滚＝`correction: true` 写一条 `corrects` 旧条目的新条目，同时 `expire_replaced: true` 把旧条目标 `expired`，历史不删。
- **审计**：审核痕落在条目 frontmatter 的 `reviewed_at`／`reviewed_by` 两个键里——只记谁、何时与状态，不记正文。企业页侧的 `AuditLog` 由调用方补 `{user, action: "knowledge-review", from, to}`（步骤 9 接）。
- **周报**：`scripts/weekly-report.mjs` 一次组装五段——评测（全部取自 `evaluate()` 的返回）、失败分层（从评测的 `rows` 统计没中的原因）、知识（审核状态分布与关系条目盘点、候选按四类计数）、体检（`runDoctor()` 的报告按类型计数，给了失败例则含归因分层）、逐例差异（直接用 `renderDiffTable()`）。**只做组装，不另算数字**；同一批跑批两次渲染逐字节一致（无时间戳，版本由 `--version` 定）。

### 2.5 召回诊断

- `search()` 的每条结果新增两个字段：
  - `source_rank`: `{ [channel]: rank }`，该条在**各通道内部**的原始名次（按该通道自己的分排）。当前通道：`lexical`（词面：BM25＋标题＋短语）与 `vector`（语义近邻，只有启用向量时才有）。一条只靠联想扩散上来的邻居没有任何通道名次，这时**不出现** `source_rank`。
  - `in_pool`: 布尔。展示出来的结果都是进了融合池的，恒为 `true`；它的用处是在失败例归因里表达「这条有没有进池」。
- 这两项**只影响输出，不影响打分与顺序**：名次用各通道自己的分算，算完就丢，不回流到排序；冻结集与现有检索用例的分数、顺序逐位不变。
- `runDoctor(roots, exclude, { failures })` 增加一类报告 `attribution_gap`：给了失败例才出，不给时返回与原来逐字段一致。归因判定在 `engine/diagnose.mjs` 的 `attributeGap`，四类：

  | 分类 | 判据 | 说明 |
  |---|---|---|
  | `miss_all_channels` | 任何通道的候选里都没有真值码 | 源头就没召回 |
  | `ranked_below_cut` | 某路有名次，但没进融合池 | 被截断线挡在外面 |
  | `in_pool_not_ranked` | 进了融合池，但没进展示的 TopK | 排丢了 |
  | `insufficient_evidence` | 没给通道日志或没给真值码 | 判不了，不猜 |

  已经在展示里的不算失败例，归因返回 `hit` 并照实说出名次，不硬塞进三类。
- 失败例格式（`scripts/recall-diagnose.mjs --cases <文件>` 的输入）：

  ```js
  { version: "…", cases: [ {
      case_id, truth_code,
      channels: { lexical: ["码…"], vector: ["码…"] },  // 按各通道自己的名次
      pool:  ["码…"],   // 融合池，按融合分
      shown: ["码…"],   // 最终展示的 TopK
  } ] }
  ```

  脚本出 markdown 归因表（每条一行：分类、通道名次、池名次、展示名次、原因），`--report` 可落文件。
- 真实通道日志的接入是后续步骤，本规格只定义字段与判据。

### 2.6 Wiki 共创栏目与批准快照

不新建 Wiki 服务、不新建数据库：栏目是授权根里的一份 JSON，快照与草稿都是普通条目。

**栏目与模板**（`engine/columns.mjs` 的 `readColumnsConfig`／`validateColumns`）

- 配置文件 `knowledge-columns.json`，形状 `{ "columns": [ … ] }`（也接受直接一个数组）。每栏：`name` 栏目名、`template` 模板（`general`／`product_basic`／`category_special`）、`contributors` 补充人、`reviewers` 审核人、可选 `category`（绑定类目，缺省当 `*`）、可选 `rules`。
- 人从哪来沿用 authz 的 `users`／`groups`：`contributors`／`reviewers` 里写用户 id 或 `group:组名`，**必须在权限表里登记过**。校验把问题一次列全：缺补充人、缺审核人、模板不认识、栏目名重复、引用没登记的人或组、规则不在受控清单。
- 按类目找栏目：先精确匹配 `category`，再 `*` 兜底；都没有返回 null，不改类目、不猜。
- 规则受控五类：`brand_pinned`（客方指定品牌时，主推不得换牌）、`model_lock`（给了精确型号时，型号硬约束）、`low_confidence_refuse`（输入置信度低于阈值时应拒答，阈值走 `rule_args.min`，缺省 0.5）、`require_exact_code`（输入给了精确编码时，推荐码必须就是它）、`category_tendency`（这一类通常选某品牌，`rule_args.to`）。规则写在知识卡上（`rule: <值>`，只写在 `knowledge` 条目上），生效条件＝`review_status: approved` 且卡上 `column` 指向该栏目。`activeRules()` 只返回此刻真正生效的规则集合；草稿卡、别的栏目的卡都不算。
- **倾向不是约束**：`category_tendency` 只回答「这一类平时多选谁」，用 `tendencyFor(root, column, category)` 查，**不参与 `checkRecommendation` 的违规判定**——客人选了别的牌子只是偏离倾向，不算违规。
- 规则可带**参数**与**适用范围**：`rule_args: min=0.6;allowed=甲牌,乙牌`、`applies_to: category=某类目;brand=某品牌`（格式 `k=v;k=v`，分号分隔；不写 `applies_to` 表示不限条件）。`activeRuleCards()` 把规则连同参数与范围一起带出；`ruleApplies(appliesTo, context)` 逐项比对，场景没给某个维度时这条规则不适用——不替人放宽。参数必须挂在一条规则上，格式错、没 `rule` 都拒绝且不写库。
- `checkRecommendation({ rules, input, recommendation })` 是纯函数，只回答两条：客方给了品牌没被换掉、给了精确型号没被换成别的型号。没给对应输入字段时那条规则不参与判定。推荐排序由评测侧验，知识侧只验「规则卡在不在、生不生效、这条推荐违没违」。

**草稿与批准快照**

- 草稿＝`review_status: draft` 的知识条目（2.2／2.4 已定义）。
- 批准快照：`ingest({ review: "approve", snapshot: true, … })` 在批准的同时，把这条条目的整份内容复制到 `<root>/knowledge-snapshots/<slug>-v<n>.md`，`n` 从 1 起、历史不删。快照头部只记 `snapshot_of`／`snapshot_version`／`snapshot_at`／`reviewed_by`，并写 `suppress: true` 与 `no_index: true`——快照不上检索面，也不写 `entry_kind`，不进周报的知识统计。
- 默认不写快照：不带 `snapshot` 时与 #42 的「只改三个键」行为逐字节一致，既有调用方不受影响；审核入口（页面／MCP）带 `snapshot: true`。
- 回滚：`restoreSnapshot({ root, entry, version, reviewed_by })` 把那一版原文写回条目，并在写回前**先给当前版本也留一版快照**（回滚可逆）；写回后留 `restored_from`／`restored_at` 痕，状态跟着快照走（快照是批准时拍的，回滚回来就是那一版的 approved）。版本不存在、快照为空都拒绝且不改库。

**结构化回填**（`scripts/knowledge-columns.mjs --backfill`）

- 扫已生效（`approved`）的知识卡，按条目已有的 `category`（或 `selected_category`）找栏目：找到就补 `column`／`column_template`、写 `backfill_status: done`；找不到就写 `backfill_status: skipped` 与 `backfill_reason`，不改类目、不猜。快照与草稿不参与回填。
- 改头复用 `ingest` 导出的 `setFrontmatterKeys`——与审核改状态是同一套写头规则，不写第二份。

**MPM 异常记录**（`scripts/knowledge-columns.mjs --mpm`）

- 输入 `{ "items": [ { case_id, input_code, matched_code, category } ] }`。`matched_code` 为空的才产异常，匹配成功的不产。
- 每条写成一条 `entry_kind: knowledge`、`review_status: draft`、`event: mpm_mismatch` 的条目，正文含用例编号、输入编码、类目与匹配结果。草稿不参与检索，等人审：审核通过＝已人工处理，否掉＝不处理，记录都留着。
- `scanIssues(root)` 按 `event: mpm_mismatch` 扫回全部异常记录（含被否掉的），给出路径、用例编号与当前状态——「可查」由它支撑。

### 2.7 对影构件指标报告

只评对影自己：分子分母都以对影的输入/输出为准，真值取业务金标，不需要上游系统上线、不需要采购采纳记录。排序、兜底、展示、采购确认都不测（不是对影的行为）。落点 `scripts/metrics-report.mjs`，五组 14 条：

| 组 | 编号 | 指标 | 分子 ÷ 分母 | 数据来源 |
|---|---|---|---|---|
| 召回 | S1／S2 | 同物 Top1／Top5 | 命中 ÷ 严格口径用例 | `evaluate()` 的 `metrics.same_item` |
| 召回 | S3 | 召回覆盖率 | 有候选 ÷ 全部 | `metrics.coverage` |
| 召回 | S4 | 未进池率 | `same_item_rank == null` 的用例 ÷ 严格口径 | `evaluate().rows` |
| 采信 | K1 | 已确认来源占比 | 已确认（`confirmed: true` 或 `entry_kind: product`）÷ 映射到条目的候选 | 候选码 → `material_code`／`code` 映射 |
| 采信 | K2 | 未确认混入率 | 非 approved 的知识条目 ÷ 同上 | 同上 |
| 时效 | T1 | 沉默与作废剔除率 | 未泄漏 ÷ 根里沉默/作废条目 | `suppress`／`isInactiveRelation` |
| 时效 | T2 | 取代链可追溯率 | 继任者在库里 ÷ 被取代条目 | `superseded_by` |
| 勘误 | W1 | 旧卡退出率 | 勘误成功且未再被召回 ÷ 勘误次数 | `--ingest-log` |
| 勘误 | W2 | 留痕覆盖率 | 带谁/何时/指向的勘误 ÷ 勘误次数 | 同上 |
| 闭环 | L1 | 知识卡生效率 | approved ÷ 全部知识卡 | `scanKnowledge()` |
| 闭环 | L2 | 生效增益 | 生效后同物 Top5 例数 − 生效前 | `--before` 同批跑批 |
| 工程 | E1 | 检索 P95 延迟 | 计时样本的 95 百分位 | `--timings` |
| 工程 | E2 | 权限隔离 | 能读到真值库的用户数（恒为 0） | `resolveUserLibs()` |

规则：
- **复用不重算**：召回组直接取 `evaluate()` 的口径，闭环组取 `scanKnowledge()`，权限取 `resolveUserLibs()`——不写第二套指标算法。
- **缺数据就标缺**：没给勘误日志/计时样本/权限表/生效前跑批时，对应指标标 `no-data` 并写明缺什么，绝不拿 0 冒充达标。
- **未达标可被 CI 看到**：有 `fail` 项时进程退出码 1。
- 只输出报告，不改库、不改排序、不影响检索。

**分层看（`--strata`）**

混在一起的总分可能掩盖两类完全不同的表现，所以支持按调用方给的分组把召回组拆开：

- 输入两种写法都收：`{ "分组名": ["用例…"] }` 或 `{ "用例": "分组名" }`。**分组由调用方提供**，仓内不认任何业务字段名。
- 只拆召回组（同物 Top1/Top5、覆盖率、未进池率）——卡库、勘误、工程三组是全局面，不按业务分层。
- 没分到组的用例单列一行「未分组」，不硬塞进任何一组；分组里写了跑批里不存在的用例号时给提示，不装作分到了。
- 不给 `--strata` 时输出与原来逐字节一致。

### 2.8 交付证据包

四条基准（D1 任务贯通／D2 回归表／D3 裁定记录／D4 栏目说明）各出一段，落点 `scripts/delivery-pack.mjs`，一条命令生成六个文件：

| 文件 | 内容 | 复用 |
|---|---|---|
| `00-README.md` | 版本四段、口径、四条基准的状态表 | — |
| `D1-任务贯通.md` | 一条用例的输入→召回 Top5→真值→版本 | 跑批行 |
| `D2-回归表.md` | 双口径指标 + 逐例差异 | `renderReport(evaluate())` |
| `D3-裁定记录.md` | 品牌冲突、同物异码各一条，串到知识候选与根里对应的卡（给路径、审核状态，并区分**既有知识卡**与**候选草稿**；没有就写「需新写」） | `extractKnowledgeCandidates` + `scanKnowledge` + 别名／类目／物料码索引 |
| `D4-栏目说明.md` | 栏目/模板/责任人 + 配置校验 + 卡片归属 + MPM 异常 + **类目特殊栏目的数据来源与审核责任**；文件开头标明「说明材料，不代表管理人已说明」 | `validateColumns`／`columnForCategory`／`scanIssues` |
| `metrics.md` | 对影构件 14 条指标 | `buildMetrics`／`renderMetrics` |

规则：
- **D1 只认生产工作流 ID**：`--workflow-map`（case_id → 生产工作流 ID）给了才算完成；只给 `--task-map`（业务任务号）标「部分」，并在表里注明「业务任务号，不是生产工作流 ID」——任务号与工作流 ID 不是一回事，给任务号就判完成会让判定偏宽。
- **缺口写明，不假装完成**：没给决策记录 → D3 标「缺」；没给栏目配置 → D4 标「缺」；没给任务号/工作流 ID → D1 标「部分」并在正文写清缺什么。文件照出，骨架不空转。
- **两条裁定优先取不同用例**：一条决策常同时落两类，证据包要两条能分开讲的样例。
- **候选到卡只按键比对**：别名对别名（整串与拆分后的每一项都收）、类目对类目、物料码对物料码；关系卡还要按 `relation_target` 指向的条目码归档——同物异码候选只给码，不看这一层就永远匹配不上。找不到就写「无对应卡，需新写」，不做模糊匹配、不装作链上了。
- **含真实数据的包不随仓库分发**：脚本进仓、产物写仓外；包内只留聚合与结论。
- 不重算任何指标：D2、metrics 都调用已有函数。

## 三、验收清单

| # | 条款 | 测试名（拟定） |
|---|---|---|
| A1 | 运行身份无法解析真值根 | `authz: truth root not resolvable by runtime users` |
| A2 | 真值根误入运行根列表时检索与评测都报错 | `eval: truth root in runtime roots is rejected` |
| A3 | 现有 frontmatter 条目（无新键）行为不变 | `state: legacy entries unaffected` |
| A4 | `review_status: draft` 的条目不出现在生产检索；索引路径与全量路径都不出现；审核通过后才被提起，转出 approved 又退出 | `审核: 草稿不上检索面，approve 之后才被提起；reject 与 pending 同样不提起`、`知识草稿不进索引，审核通过后重建才进；转出 approved 又退出` |
| A5 | `relation_type: wrong/obsolete` 不参与召回、排序与判分：自己不上检索面，也不参与联想扩散、不把邻居带出。八类受控取值；计入同物命中的只有 `exact`／`recode`／`temp_to_formal`，`pack_diff` 要确认可换算；关系只写在 `knowledge` 条目上；关系目标的报错按「关系目标」说，不指向 `replaces` | `关系: wrong / obsolete 不上检索面，其余类型照常可检索`、`关系: 错误关系条目不参与联想扩散，带不出邻居`、`关系: 计入同物命中的只有完全同物、新旧编码、临时代码转正；包装差异要确认可换算`、`关系: 非法类型、缺目标、目标不存在、越界都拒绝且不改库` |
| A5b | 别名卡：审核通过且带同物类关系的才扩展，带出目标并标 `via_alias`；草稿卡、错误关系、`variant_config`／`business_alt` 都不扩展；没有卡时生词照旧召回不到；原词查询行为不变；写入接口要求别名与关系成对；超长头部不作卡 | `别名: 已生效的别名卡让生词召回到目标条目，并标出是哪张卡带进来的` 等六条 |
| A6 | 编码口径 Top1/Top5 与手算一致 | `eval: code metrics match hand count` |
| A7 | 同物口径同时输出，不得只出高的 | `eval: same-item metrics always reported` |
| A8 | `system_failed` 不计入业务拒答 | `eval: system failure not counted as refusal` |
| A9 | 缺 version 时双口径评测报错 | `eval: metrics require version` |
| A10 | 真值冲突用例被剔除且记录条数 | `eval: excluded cases are counted` |
| A11 | 知识候选四类各能产出；证据不足不产（人工确认的例外）；同一对证据合并计数；草稿带原始引用与影响面；草稿不被检索提起；不给决策时 doctor 与原来一致 | `知识候选: 四类各产出，同一对证据合并计数并带上原始用例`、`知识候选: 证据不足不产；有人工确认的一条也产`、`知识候选: 写成草稿——entry_kind knowledge、review_status draft、正文带证据与影响面；草稿不被检索提起` |
| A12 | 审核状态非法迁移被拒（已作废的不能改回来）；重复审核幂等；审核与改错/删除互斥；状态值受控 | `审核: 状态迁移有规矩——已作废的不能改回来，重复审核幂等；与改错删除互斥`、`审核: 草稿写入带 review_status，非法状态值拒绝且不写库` |
| A13 | 回滚后回到上一版且历史保留（旧版全文在、继任指向在、旧版退出检索面） | `审核: 审核痕只有谁与何时，不含正文；回滚保留旧版全文与继任指向` |
| A14 | 审核痕只有谁与何时，不含正文 | `审核: 审核痕只有谁与何时，不含正文；回滚保留旧版全文与继任指向` |
| A15 | 检索结果带 `source_rank` 与 `in_pool` 时分数与顺序不变；只靠联想上来的邻居不出现 `source_rank`；向量名次也标出 | `输出字段: 展示的结果都有 in_pool，词面名次按词面分给；顺序与分数不受影响`、`输出字段: 联想带出来的邻居没有词面名次时，不给 source_rank`、`输出字段: 向量通道的名次也标出来` |
| A16 | 三类归因在夹具上判定正确（各两例）；证据不足标注不猜；已经展示的不硬塞进三类；`runDoctor` 给了失败例才多一行 | `归因: 任一路都没召回——两例都判 miss_all_channels`、`归因: 进了通道没进池——两例都判 ranked_below_cut`、`归因: 进了池没排上——两例都判 in_pool_not_ranked`、`归因: 证据不足不猜；已经展示的不硬塞进三类`、`doctor: 给了失败例才多归因行与 gaps；不给时与原来一致` |
| A17 | 企业页与 MCP 的审核动作效果一致（页面 approve 后两处都能提起、reject 后两处都不提起）；无写权限拒绝且不改状态；审计记 from/to 不记正文；普通记忆不出审核入口 | `审核：页面点「这条可以了」，草稿生效、检索能提起，与引擎（MCP 走的同一函数）一致`、`审核：否掉之后页面与引擎都不再提起；审计记 from/to，不记正文`、`审核：没有写权限拒绝、非法意图拒绝、普通记忆不显示审核入口` |
| A18 | 真值字段写法不对（行内注释、清单外原因、自相矛盾、多个主码）直接报错，不猜着读；合法写法变体照常接受 | `评测: 真值字段受控——行内注释、清单外原因、自相矛盾都报错，不猜着读` |
| A19 | 剔除三项互斥，之和等于剔除总数；被剔除的用例不进严格口径分子 | `评测: 剔除三项互斥，加起来恒等于剔除总数` |
| A20 | 业务可替代单列统计，不计入同物，也不算编码命中 | `评测: 业务可替代单列统计，不计入同物；命中时不记成未进池` |
| A21 | 进池排丢与未进池分得开；只有大小写不同不算命中但点明；降级但命中算命中 | `评测: 同物码排到前五之外记进池排丢；只有大小写不同不算命中但点明` |
| A22 | 逐例表带输入摘要，行数等于用例数，表格不被输入撑破 | `评测: 逐例表带输入摘要；输入里的竖线不会撑破表格` |
| A23 | 周报：同一批跑批两次渲染逐字节一致；评测数字与 `evaluate()` 逐项对得上（不二次计算）；知识审核进度、失败分层、体检计数准确；给了决策/失败例才出候选与归因两段 | `周报: 同一批跑批两次，渲染逐字节一致`、`周报: 评测数字与 evaluate 逐项对得上，不二次计算`、`周报: 知识审核进度统计准确（五态、错关系、普通笔记不混入）`、`周报: 失败分层合计与未中例数一致；剔除的不算失败但可见`、`周报: 给了决策与失败例才出候选与归因两段；不给时写明不产` |

| A24 | 栏目配置一次列全问题（缺补充人/审核人、重名、模板不认识、引用没登记的人或组、规则不在清单）且合法配置通过；类目精确匹配优先、`*` 兜底、无匹配为 null；五条规则场景（指定品牌不得换牌、精确型号硬约束、低置信应拒答含阈值覆盖、精确编码、类目倾向）只在规则卡已生效、属于该栏目时判定，输入缺字段不判；类目倾向能按类目查出来但不进违规判定（倾向不是约束）；规则参数与适用范围能解析、带出、逐项比对（场景缺维度即不适用）；参数必须挂在规则上且格式错拒绝；MPM 匹配失败产可查可审的异常记录且匹配成功的不产；批准快照按版本留存、不影响检索面、可回滚且回滚可逆；回填按已有类目找栏目，没有就不填并说清原因 | `栏目: 配置校验一次看全——缺人、重名、模板不认识、引用没登记的人都报`、`场景一: 指定品牌时，主推品牌不得覆盖客方品牌（规则卡生效才判）`、`场景二: 未指定品牌但给了精确型号，规则卡要求型号硬约束`、`规则卡: 低置信应拒答；阈值可被 rule_args.min 覆盖`、`规则卡: 要求精确编码时，推荐码必须就是它`、`规则卡: 类目倾向能查出来，但不进违规判定——倾向不是约束`、`规则卡: 参数与适用范围——能解析、能带出、逐项比对`、`场景三: MPM 匹配失败产出异常记录，可查、可审`、`快照: 批准时留一版；回滚回到那一版，当前版本也先留一版（回滚可逆）`、`回填: 按已有类目找栏目；没类目或不匹配的记 skipped，不猜` |

| A25 | 对影构件指标 14 条齐全；召回组直接取 `evaluate()` 口径；候选码能映射回条目才谈采信，未映射的在说明里单列；沉默条目混入候选时 T1 立刻掉下来；取代链断链时 T2 报未达标；缺日志/计时/权限表/生效前跑批一律标缺数据不冒充；给了数据就真算（含权限泄漏与 P95）；给了分组时按组拆开算召回、未分组单列、幽灵用例号给提示，不给分组时输出不变 | `指标: 14 条齐全，召回组直接取 evaluate 的口径`、`分层: 按调用方给的组拆开算召回，未分到组的单列，不硬塞`、`分层: 两种写法都收；分组里写了不存在的用例号会提示`、`分层: 不给分组时输出与原来一致` 等九条 |

| A26 | 证据包六个文件齐；给全输入时四条基准都完成；缺决策/栏目/任务号时仍出骨架并把缺口写明（不是假装完成）；只给一类裁定时标部分；写盘文件可读；两条裁定优先取不同用例 | `证据包: 给全输入时四条基准都完成，六个文件齐`、`证据包: 缺决策、栏目、任务号时仍出骨架，把缺口写明而不是假装完成`、`证据包: 裁定挑选按类型分开` 等五条 |

A6–A10 与 A18–A22 的用例在 `tests/acceptance-dry-run.test.mjs`，名字以「评测: 」开头；A24 的用例在 `tests/columns.test.mjs`，名字以「栏目: 」「场景」「快照: 」「回填: 」开头；A25 的用例在 `tests/metrics-report.test.mjs`，名字以「指标: 」开头；A26 的用例在 `tests/delivery-pack.test.mjs`，名字以「证据包: 」开头。

## 四、回归护栏（本阶段不许退化的现有行为）

1. 检索分数与顺序：`tests/search.test.mjs`、`tests/engine.test.mjs` 全绿，标定用例分数不变。
2. 沉默/取代：`suppress`、`suppress_when`、`superseded_by` 语义与用例不变。
3. 门控三档与词面重排：`tests/gate.test.mjs` 全绿。
4. MCP 契约：`memory_surface` / `memory_doctor` / `memory_ingest` / `session_archive` 的 schema 与结果文本不退化（新增字段只能追加）。
5. 企业页：检索、改错、删除、分库权限、审计行为不变。
6. 会话层：`session/` pytest 93 全绿；`check_engine.py` PASS。
7. 零依赖：`package.json` 依赖不增；不引入 sqlite 库。

## 五、边界

- 不改 `engine/core.mjs` 排序主路径（BM25、时间先验、联想扩散、词面重排）的算法；新字段只走输出层。唯一进排序流程的是对 `wrong`／`obsolete` 条目的排除：并入既有沉默集合，不扩散、也不被带出。库里没有这类条目时分数与顺序逐位不变。
- 别名扩展是第二处进排序流程的改动，范围只有一处：别名目标的定向加分（见 2.2）。BM25、时间先验、联想扩散、词面重排的算法都不动；没有生效别名卡、或检索词没命中别名时，分数与顺序逐位不变。别名卡要人审核通过才生效，草稿不扩展。
- 不新增数据库、不新增服务进程、不新增第二套状态机：知识状态就写在 frontmatter 里。
- 不做 Wiki 应用：栏目是一份 `knowledge-columns.json`（权限沿用 authz 的 users/groups），批准快照是 `suppress` + `no_index` 的普通条目，回填是脚本，异常记录是草稿条目。四样都不新建服务、不建库。
- 现有 82 张类目卡（全 Low、样本为零）只用于验收导入／认领／审核流程，**不作为分类依据**。
- 不做客户字段硬编码：品牌、型号、类目取自条目字段，不写死任何一家的枚举。
- 客户真实数据不进仓库；夹具一律虚构。
- 指标必须带分子、分母与版本；不接受只报一个百分比。

## 六、分期（对应开发步骤表）

- 一期（步骤 2–3）：真值根隔离 + 编码口径评测。
- 二期（步骤 4–5）：同物八类 + 知识状态机。
- 三期（步骤 6–7）：知识候选与周报。
- 四期（步骤 8–9）：召回诊断 + 企业页/MCP 暴露审核。
- 五期（步骤 10–12）：真实数据验证与联调（等数据与日志）。
- 交付期（步骤 13–14）：知识栏目与审核快照、按交付基准演练。13 的栏目配置、快照、回填、MPM 异常在 2.6 定义（验收 A24），不等客户数据即可做。

**交付基准（四条，缺一不算交付）**：①同一条真实任务的工作流 ID 串起输入→召回→决策，并填上生产版本；②独立导入用例库，产出带版本、分子、分母与逐例差异的回归表；③采购能裁定一条品牌冲突和一条同物异码，产品能追溯到需修订的知识卡；④Wiki 管理人能说明通用栏目维护流程与类目特殊栏目的数据来源和审核责任。
