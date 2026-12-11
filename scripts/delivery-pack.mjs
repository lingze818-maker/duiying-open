#!/usr/bin/env node
/**
 * scripts/delivery-pack.mjs — 交付证据包（D1–D4 骨架 + 能跑的部分真跑）。
 *
 * 四条基准（交接说明 §5）里，哪些现在能出真数、哪些还缺现场输入，一次说清：
 * - D2 回归表：直接 `renderReport(evaluate(...))`——不重算；
 * - D3 裁定记录：从决策记录里挑一条品牌冲突、一条同物异码，串「输入 → Top5 → 选码 →
 *   知识候选」，链到根里的卡与审核状态；
 * - D4 栏目说明：栏目配置校验 + 知识卡状态 + 栏目归属 + MPM 异常（复用 columns.mjs）；
 * - D1 任务贯通：`--workflow-map`（case_id → 生产工作流 ID）才算完成；只给 `--task-map`（业务任务号）标部分。
 * 另附 metrics.md（复用 metrics-report）。
 *
 * 证据包只留聚合与结论，不留原文；含真实数据的包写在仓外。
 *
 *   node scripts/delivery-pack.mjs --root <语料根> --truth <真值根> --runs <跑批.json> \
 *        --version '{"workflow":"…","knowledge":"…","product":"…","run_at":"…"}' \
 *        [--decisions <决策.json>] [--columns <columns.json>] [--workspace <workspace.json>] \
 *        [--workflow-map <工作流.json>] [--task-map <任务号.json>] [--out <目录>]
 */
import fs from "node:fs";
import path from "node:path";
import { evaluate, renderReport } from "./acceptance-dry-run.mjs";
import { buildMetrics, renderMetrics } from "./metrics-report.mjs";
import { scanKnowledge } from "./weekly-report.mjs";
import { readColumnsConfig, validateColumns, columnForCategory, scanIssues } from "../engine/columns.mjs";
import { extractKnowledgeCandidates, describeCandidate, normalizeTerm } from "../engine/knowledge.mjs";
import { walkMarkdown, readFrontmatterOnly, resolvedRoot, SKIP_DIRS } from "../engine/scan.mjs";
import { reviewStatusOf } from "../engine/lib.mjs";

const cell = v => String(v ?? "").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");

/** 决策记录里的字段，容忍 input / 顶层两种写法。 */
function facts(d) {
  const input = d?.input ?? {};
  const sel = d?.selected_facts ?? {};
  return {
    caseId: String(d?.case_id ?? "").trim(),
    inputBrand: String(input.brand ?? "").trim(),
    inputName: String(input.name ?? "").trim(),
    selected: String(d?.selected ?? "").trim(),
    selectedBrand: String(sel.brand ?? "").trim(),
    selectedName: String(sel.name ?? "").trim(),
    candidates: (Array.isArray(d?.candidates) ? d.candidates : []).map(c => String(typeof c === "string" ? c : c?.code ?? "")).filter(Boolean),
    correctedFrom: String(d?.corrected_from ?? "").trim(),
  };
}

/**
 * 从决策里挑一条「品牌被换」与一条「同物异码」，优先取不同用例——
 * 一条裁定往往同时落两类，证据包要的是两条各自独立、能分开讲的样例。
 */
export function pickRulings(decisions = []) {
  const list = (Array.isArray(decisions) ? decisions : []).map(facts).filter(d => d.caseId);
  const brand = list.find(d => d.inputBrand && d.selectedBrand && d.inputBrand.toLowerCase() !== d.selectedBrand.toLowerCase()) || null;
  const isRecode = d => (d.correctedFrom || d.candidates[0]) && d.selected && (d.correctedFrom || d.candidates[0]) !== d.selected;
  const recode = list.find(d => d.caseId !== brand?.caseId && isRecode(d)) || null;
  return { brand, recode };
}

/**
 * 一次扫根，建好 D3 与 D4 都要用的索引：
 * 别名 → 卡、类目 → 卡、物料码 → 卡，外加栏目分布。只收 `entry_kind: knowledge`。
 * 别名索引同时收「整串」与「拆分后的每项」——候选的 from 可能是整串叫法。
 * 关系卡按 `relation_target` 指向的条目码归档——同物异码候选只给码，不看这一层就永远匹配不上。
 */
function scanKnowledgeIndex(root, exclude) {
  const skip = exclude ? new Set([...SKIP_DIRS, ...exclude]) : SKIP_DIRS;
  const rootFwd = resolvedRoot(root);
  const byAlias = new Map();
  const byCategory = new Map();
  const byCode = new Map();
  const knowledge = [];
  const columns = { total: 0, byColumn: new Map(), noColumn: 0 };
  // 第一遍：所有条目的 相对路径 → 物料码，关系卡要按目标码归档。
  const codeOfRel = new Map();
  const files = [];
  for (const file of walkMarkdown(rootFwd, skip)) {
    const fm = readFrontmatterOnly(file);
    const rel = String(file).replace(/\\/g, "/").replace(rootFwd + "/", "");
    const code = String(fm.get("material_code") ?? fm.get("code") ?? "").trim().toLowerCase();
    if (code) codeOfRel.set(rel, code);
    files.push({ rel, fm });
  }
  const byTargetCode = new Map();
  for (const { rel, fm } of files) {
    if (String(fm.get("entry_kind") ?? "").trim().toLowerCase() !== "knowledge") continue;
    // 「候选草稿」的判据是它怎么来的（`event: knowledge_candidate`），不是路径——
    // 既有知识卡也可能存在 ingest/ 下。搞错这一点，真实数据上会把老卡误报成草稿。
    const cameFromCandidate = String(fm.get("event") ?? "").trim() === "knowledge_candidate";
    const item = { path: rel, status: reviewStatusOf(fm), source: cameFromCandidate ? "candidate" : "existing", fm };
    knowledge.push(item);
    columns.total += 1;
    const col = String(fm.get("column") ?? "").trim();
    if (col) columns.byColumn.set(col, (columns.byColumn.get(col) ?? 0) + 1);
    else columns.noColumn += 1;

    const aliasRaw = String(fm.get("alias") ?? "");
    const whole = normalizeTerm(aliasRaw);
    if (whole && !byAlias.has(whole)) byAlias.set(whole, item);
    for (const a of aliasRaw.split(/[,，、]/).map(s => s.trim()).filter(Boolean)) {
      const key = normalizeTerm(a);
      if (key && !byAlias.has(key)) byAlias.set(key, item);
    }
    const cat = String(fm.get("category") ?? "").trim();
    if (cat) {
      if (!byCategory.has(cat)) byCategory.set(cat, []);
      byCategory.get(cat).push(item);
    }
    const code = String(fm.get("material_code") ?? fm.get("code") ?? "").trim().toLowerCase();
    if (code && !byCode.has(code)) byCode.set(code, item);
    const target = String(fm.get("relation_target") ?? "").trim().replace(/\\/g, "/");
    const targetCode = target ? codeOfRel.get(target) : "";
    if (targetCode) {
      if (!byTargetCode.has(targetCode)) byTargetCode.set(targetCode, []);
      byTargetCode.get(targetCode).push(item);
    }
  }
  return { knowledge, byAlias, byCategory, byCode, byTargetCode, columns };
}

/**
 * 候选 → 根里的卡。找到就给路径与审核状态，没找到就是「需新写」。
 * 只按候选自己的键去比对（别名对别名、类目对类目、码对码），不模糊匹配；
 * 同物异码既认卡上的码，也认关系卡指向的那个码。
 */
function cardsForCandidate(c, index) {
  if (c.type === "brand_alias" || c.type === "name_synonym") {
    return [...new Set([index.byAlias.get(normalizeTerm(c.from)), index.byAlias.get(normalizeTerm(c.to))].filter(Boolean))];
  }
  if (c.type === "same_item_code") {
    const keys = [normalizeTerm(c.to), normalizeTerm(c.from)];
    const direct = keys.map(k => index.byCode.get(k)).filter(Boolean);
    const viaRelation = keys.flatMap(k => index.byTargetCode.get(k) ?? []);
    return [...new Set([...direct, ...viaRelation])];
  }
  if (c.type === "category_rule") {
    return index.byCategory.get(String(c.category ?? "").trim()) ?? [];
  }
  return [];
}

/**
 * 生成证据包内容（不写盘）。返回 { files, status }。
 * files: { "00-README.md": "...", ... }；status: 四条基准各自的状态。
 */
export function buildDeliveryPack(p = {}) {
  const { root, truthRoot, runs, version, decisions, columns, workspace, taskMap, workflowMap, exclude } = p;
  const evaluation = evaluate({ truthRoot, runs, version });
  const knowledge = scanKnowledge({ root, exclude });
  const metrics = buildMetrics({ root, truthRoot, runs, version, exclude });
  const rulings = pickRulings(decisions);
  const columnsCfg = Array.isArray(columns) ? columns : null;
  const colCheck = columnsCfg ? validateColumns(columnsCfg, workspace ?? {}) : null;
  const index = scanKnowledgeIndex(root, exclude);
  const tally = index.columns;
  const issues = scanIssues(root, exclude ? new Set([...SKIP_DIRS, ...exclude]) : SKIP_DIRS);
  const candidates = extractKnowledgeCandidates(decisions ?? []);

  const eligible = evaluation.rows.filter(r => r.strict_eligible);
  const shownCase = eligible.find(r => r.code_hit_top5) ?? eligible[0] ?? evaluation.rows[0] ?? null;

  // D1 要的是「生产工作流 ID」，业务任务号（taskMap）只能算部分——
  // 两者都不给时按缺处理。给了任务号就判完成，判定会偏宽。
  const caseId = shownCase?.case_id;
  const workflowId = String(workflowMap?.[caseId] ?? "").trim();
  const taskNo = String(taskMap?.[caseId] ?? "").trim();

  // 版本四段要真有值：空着或写「待提供/unspecified」这类占位都不算生产版本。
  const PLACEHOLDER = /^(待提供|未提供|未给出|unspecified|待定|待补|tbd|unknown|todo|-|—)$/i;
  const versionKeys = ["workflow", "knowledge", "product", "run_at"];
  const versionMissingKeys = versionKeys.filter(k => {
    const v = String(version?.[k] ?? "").trim();
    return !v || PLACEHOLDER.test(v);
  });
  const versionReal = versionMissingKeys.length === 0;
  const d1Gaps = [];
  if (!workflowId) d1Gaps.push("生产工作流 ID");
  if (versionMissingKeys.length) d1Gaps.push("生产版本（" + versionMissingKeys.join("、") + "）");

  const status = {
    D1: shownCase && workflowId && versionReal ? "ok" : (shownCase ? "partial" : "missing"),
    D2: "ok",
    D3: rulings.brand && rulings.recode ? "ok" : (rulings.brand || rulings.recode ? "partial" : "missing"),
    D4: colCheck ? (colCheck.ok ? "ok" : "partial") : "missing",
  };

  const files = {};

  files["00-README.md"] = [
    "# 交付证据包",
    "",
    `版本：workflow=${version?.workflow ?? "-"} · knowledge=${version?.knowledge ?? "-"} · product=${version?.product ?? "-"} · run_at=${version?.run_at ?? "-"}`,
    "",
    `口径：真值 ${evaluation.total} 条，严格口径 ${eligible.length} 条；分母一律是严格口径（覆盖率除外）。`,
    "",
    "| 基准 | 状态 | 说明 |",
    "|---|---|---|",
    `| D1 任务贯通 | ${status.D1 === "ok" ? "完成" : status.D1 === "partial" ? `部分（缺：${d1Gaps.join("、")}）` : "缺"} | 用生产工作流 ID 与生产版本串输入→召回→决策；占位值不算 |`,
    `| D2 回归表 | 完成 | 见 D2-回归表.md，含双口径与逐例差异 |`,
    `| D3 裁定记录 | ${status.D3 === "ok" ? "完成（两条）" : status.D3 === "partial" ? "部分（只有一条）" : "缺（没给决策记录）"} | 品牌冲突 + 同物异码各一条 |`,
    `| D4 栏目说明 | ${status.D4 === "ok" ? "完成" : status.D4 === "partial" ? "配置有问题，见明细" : "缺（没给栏目配置）"} | 栏目/模板/人 + 状态 + 归属 + 异常 |`,
    "",
    "本包只留聚合与结论，不留原文；含真实数据的包不随仓库分发。",
    "",
  ].join("\n");

  // D1
  const shownDecision = (Array.isArray(decisions) ? decisions : []).find(d => String(d?.case_id ?? "").trim() === shownCase?.case_id) ?? null;
  const decisionLine = shownDecision
    ? `选码 ${cell(shownDecision.selected || "—")}${shownDecision.corrected_from ? `（改码自 ${cell(shownDecision.corrected_from)}）` : ""}${shownDecision.source === "baseline" ? "，来源：历史基线（不是采购确认）" : (shownDecision.source === "actual" ? "，来源：采购实际选码" : "")}；确认 ${shownDecision.confirmed === true && shownDecision.source !== "baseline" ? "是" : "否"}`
    : "（交接包未给这条的决策记录）";
  const versionMissing = ["workflow", "knowledge", "product", "run_at"].filter(k => !String(version?.[k] ?? "").trim() || PLACEHOLDER.test(String(version?.[k] ?? "").trim()));
  files["D1-任务贯通.md"] = shownCase ? [
    "# D1 · 一条任务贯通",
    "",
    "| 段 | 内容 |",
    "|---|---|",
    `| 任务标识 | ${cell(workflowId ? `${workflowId}（生产工作流 ID）` : (taskNo ? `${taskNo}（业务任务号，不是生产工作流 ID）` : "（交接包未给工作流 ID；当前用 case_id 代替）"))} |`,
    `| 用例 | ${cell(shownCase.case_id)} |`,
    `| 输入 | ${cell(shownCase.input ?? "—")} |`,
    `| 召回 Top5 | ${shownCase.candidates.map(cell).join(" / ")} |`,
    `| 真值 | ${cell(shownCase.truth_code)}${shownCase.same_item_rank === 1 || shownCase.code_rank === 1 ? "（第一位命中）" : ""} |`,
    `| 结果 | 编码 ${shownCase.code_rank == null ? "未进池" : "第 " + shownCase.code_rank + " 位"}；同物 ${shownCase.same_item_rank == null ? "未进池" : "第 " + shownCase.same_item_rank + " 位"} |`,
    `| 决策 | ${decisionLine} |`,
    `| 版本 | workflow=${version?.workflow ?? "-"} / knowledge=${version?.knowledge ?? "-"} / product=${version?.product ?? "-"} / run_at=${version?.run_at ?? "-"}${versionMissing.length ? `（缺：${versionMissing.join("、")}）` : ""} |`,
    "",
    status.D1 === "ok" ? "" : `> 缺口：${d1Gaps.join("、")}待部署负责人提供；占位值（待提供/unspecified 之类）不算生产版本。本段先用现有标识串起输入、召回、真值与决策四段。`,
    "",
  ].join("\n") : "# D1 · 一条任务贯通\n\n没有可用的跑批行，无法成段。\n";

  // D2
  files["D2-回归表.md"] = renderReport(evaluation);

  // D3
  const rulingBlock = (title, d, kind) => {
    if (!d) return [`### ${title}`, "", "> 缺口：决策记录里没有这一类样例。", ""];
    const rel = candidates.filter(c => {
      if (kind === "brand") return c.type === "brand_alias" && c.from === d.inputBrand;
      return c.type === "same_item_code" && (c.from === (d.correctedFrom || d.candidates[0]) || c.to === d.selected);
    });
    const linked = rel.map(c => ({ cand: c, cards: cardsForCandidate(c, index) }));
    // 卡分两类：根里原有的知识卡，与后来写进去的候选草稿（都在 ingest/ 下）。
    // 追溯要说清链到的是哪一类——候选草稿自己挂上键，不等于「追到了需修订的既有卡」。
    const tag = k => `${k.path}（${k.status}，${k.source === "candidate" ? "候选草稿" : "既有知识卡"}）`;
    const cardLine = linked.length
      ? linked.map(x => `${cell(describeCandidate(x.cand))} → ${x.cards.length ? x.cards.map(tag).join("、") : "无对应卡，需新写"}`).join("<br/>")
      : "—";
    return [
      `### ${title}`,
      "",
      "| 段 | 内容 |",
      "|---|---|",
      `| 用例 | ${cell(d.caseId)} |`,
      `| 输入 | 品牌 ${cell(d.inputBrand || "未给")} / 品名 ${cell(d.inputName || "未给")} |`,
      `| AI Top5 | ${d.candidates.slice(0, 5).map(cell).join(" / ") || "—"} |`,
      `| 采购选码 | ${cell(d.correctedFrom ? d.correctedFrom + " → " + d.selected : d.selected)} |`,
      `| 选码事实 | ${cell([d.selectedBrand, d.selectedName].filter(Boolean).join(" / ") || "—")} |`,
      `| 知识候选 | ${rel.length ? rel.map(c => cell(describeCandidate(c))).join("；") : "未产出（证据不足或类型不匹配）"} |`,
      `| 对应知识卡 | ${cardLine} |`,
      "",
    ];
  };
  files["D3-裁定记录.md"] = [
    "# D3 · 两条裁定",
    "",
    "裁定链：输入 → AI Top5 → 采购选码/改码 → 知识候选 → 知识卡 → 审核状态。",
    "",
    ...rulingBlock("一 · 品牌冲突", rulings.brand, "brand"),
    ...rulingBlock("二 · 同物异码", rulings.recode, "recode"),
    `知识卡现状：${knowledge.knowledgeTotal} 张，生效 ${knowledge.statuses.approved}、草稿 ${knowledge.statuses.draft}、待人审 ${knowledge.statuses.pending}、否掉 ${knowledge.statuses.rejected}、已作废 ${knowledge.statuses.expired}。`,
    (() => {
      const all = candidates.map(c => cardsForCandidate(c, index));
      const existing = all.filter(cards => cards.some(k => k.source !== "candidate")).length;
      const draftOnly = all.filter(cards => cards.length && cards.every(k => k.source === "candidate")).length;
      const none = all.filter(cards => !cards.length).length;
      return `追溯：本批 ${candidates.length} 条知识候选里，${existing} 条链到**既有知识卡**、${draftOnly} 条只链到**候选草稿**、${none} 条需新写（按候选的键与卡上的别名／类目／物料码比对，不做模糊匹配）。候选草稿自己挂上键，不等于追到了需修订的既有卡。`;
    })(),
    "",
  ].join("\n");

  // D4
  const d4 = [
    "# D4 · 栏目说明",
    "",
    "> 本文件是**说明材料**，供栏目管理人照着讲；它不代表管理人已经说明过，也不算④已完成。",
    "",
  ];
  if (colCheck) {
    d4.push("## 栏目与责任人", "", "| 栏目 | 模板 | 补充人 | 审核人 | 类目 | 规则 |", "|---|---|---|---|---|---|");
    for (const c of columnsCfg) {
      d4.push(`| ${cell(c.name)} | ${cell(c.template)} | ${cell((c.contributors ?? []).join("、"))} | ${cell((c.reviewers ?? []).join("、"))} | ${cell(c.category ?? "*")} | ${cell((c.rules ?? []).join("、") || "—")} |`);
    }
    d4.push("", "## 配置校验", "", colCheck.ok ? "校验通过。" : "未通过：", ...(colCheck.errors ?? []).map(e => `- ${e}`), "");
    d4.push("## 知识卡归属", "", `共 ${tally.total} 张知识卡：已归属 ${tally.total - tally.noColumn} 张，未归属 ${tally.noColumn} 张。`, "");
    if (tally.byColumn.size) {
      d4.push("| 栏目 | 张数 |", "|---|---|");
      for (const [k, v] of tally.byColumn) d4.push(`| ${cell(k)} | ${v} |`);
      d4.push("");
    }
  } else {
    d4.push("> 缺口：没给 `--columns`，栏目表与校验没法出。", "");
  }
  d4.push("## 类目异常记录", "", issues.length
    ? `共 ${issues.length} 条：` + issues.map(i => `${cell(i.caseId || i.path)}（${i.status}）`).join("、")
    : "没有 MPM 匹配失败的记录。", "");
  d4.push("## 流程三步", "", "1. 草稿：`review_status: draft`；2. 批准：`review: approve` + `snapshot: true` 留快照；3. 回填：`knowledge-columns --backfill` 补栏目归属（没有类目不猜）。", "");
  // 类目特殊栏目：数据来源与审核责任——给管理人一段能直接照着讲的话。
  const specialCols = (columnsCfg ?? []).filter(c => String(c?.category ?? "*").trim() !== "*");
  d4.push("## 类目特殊栏目的数据来源与审核责任", "");
  if (specialCols.length) {
    for (const c of specialCols) {
      d4.push(`- **${cell(c.name)}**（类目：${cell(c.category)}）：数据来源是 MPM 只读的编码、名称与层级，加上既有判定生成的分类初稿；业务只补准入、排除、相邻类目与真实案例。审核责任落在该栏目登记的审核人（${cell((c.reviewers ?? []).join("、")) || "未登记"}）；MPM 编码匹配失败的记录进「类目异常记录」，由这位审核人处理。`);
    }
  } else {
    d4.push("> 栏目配置里没有绑定具体类目的栏目（都是 `*` 兜底）。要讲「类目特殊栏目」，先在配置里加一栏并把 `category` 指向实际类目。", "");
  }
  d4.push("");
  files["D4-栏目说明.md"] = d4.join("\n");

  // 指标
  files["metrics.md"] = renderMetrics(metrics);

  return { files, status, evaluation, metrics };
}

/** 写出证据包目录，返回写出的文件清单。 */
export function writeDeliveryPack(pack, outDir) {
  fs.mkdirSync(outDir, { recursive: true });
  const written = [];
  for (const [name, content] of Object.entries(pack.files)) {
    const abs = path.join(outDir, name);
    fs.writeFileSync(abs, content, "utf8");
    written.push(abs);
  }
  return written;
}

function arg(name) {
  const i = process.argv.indexOf(name);
  if (i === -1 || i + 1 >= process.argv.length) return "";
  return process.argv[i + 1];
}

function readJson(file, what) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); }
  catch (err) { throw new Error(`读不了${what}（${file}）：${err.message}`); }
}

async function main() {
  const root = arg("--root");
  const truthRoot = arg("--truth");
  const runsFile = arg("--runs");
  const versionRaw = arg("--version");
  const outDir = arg("--out");
  if (!root || !truthRoot || !runsFile || !outDir) {
    process.stderr.write("用法：node scripts/delivery-pack.mjs --root <语料根> --truth <真值根> --runs <跑批.json> --version '<json>' --out <目录>\n");
    process.exitCode = 1;
    return;
  }
  const version = versionRaw ? JSON.parse(versionRaw) : {};
  const runs = (() => { const v = readJson(runsFile, "跑批"); return Array.isArray(v) ? v : v?.runs; })();
  const decisionsFile = arg("--decisions");
  const decisions = decisionsFile ? (() => { const v = readJson(decisionsFile, "决策记录"); return Array.isArray(v) ? v : v?.decisions; })() : [];
  const columnsFile = arg("--columns");
  const columns = columnsFile ? (readColumnsConfig(columnsFile).columns ?? null) : null;
  const workspaceFile = arg("--workspace");
  const workspace = workspaceFile ? readJson(workspaceFile, "权限表") : null;
  const taskMapFile = arg("--task-map");
  const taskMap = taskMapFile ? readJson(taskMapFile, "任务号映射") : null;
  const workflowMapFile = arg("--workflow-map");
  const workflowMap = workflowMapFile ? readJson(workflowMapFile, "工作流映射") : null;

  const pack = buildDeliveryPack({ root, truthRoot, runs, version, decisions, columns, workspace, taskMap, workflowMap });
  const written = writeDeliveryPack(pack, outDir);
  for (const f of written) process.stdout.write(`✓ ${f}\n`);
  const miss = Object.entries(pack.status).filter(([, v]) => v !== "ok").map(([k, v]) => `${k}:${v}`);
  process.stdout.write(`\n共 ${written.length} 个文件${miss.length ? "；未完整：" + miss.join("、") : ""}。\n`);
}

const invoked = process.argv[1] && process.argv[1].replace(/\\/g, "/").endsWith("scripts/delivery-pack.mjs");
if (invoked) {
  main().catch(err => {
    process.stderr.write(`delivery-pack: ${err && err.message ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
