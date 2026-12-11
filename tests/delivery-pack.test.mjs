import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { evaluate } from "../scripts/acceptance-dry-run.mjs";
import { buildDeliveryPack, writeDeliveryPack, pickRulings, isPlaceholderValue } from "../scripts/delivery-pack.mjs";

const PACK = fileURLToPath(new URL("../scripts/delivery-pack.mjs", import.meta.url));

const VERSION = { workflow: "wf-1", knowledge: "k-1", product: "p-1", run_at: "2026-12-09T16:00" };

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "duiying-pack-"));
}

function put(root, rel, body) {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, body, "utf8");
}

function corpus(root, truthRoot) {
  put(root, "products/001.md", "---\nentry_kind: product\nmaterial_code: C001\nconfirmed: true\n---\n\n# 商品一\n\n内容。\n");
  put(root, "products/002.md", "---\nentry_kind: product\nmaterial_code: C002\n---\n\n# 商品二\n\n内容。\n");
  put(root, "knowledge/k1.md", "---\nentry_kind: knowledge\nreview_status: approved\ncolumn: 通用栏\n---\n\n# 知识一\n\n规则。\n");
  put(truthRoot, "A.md", "---\nentry_kind: truth\ncase_id: A\ntruth_code: C001\ninput: 甲类物料\n---\n\n# A\n");
  put(truthRoot, "B.md", "---\nentry_kind: truth\ncase_id: B\ntruth_code: C002\ninput: 乙类物料\n---\n\n# B\n");
}

const RUNS = [
  { case_id: "A", candidates: ["C001", "X9"], state: "success_with_candidates" },
  { case_id: "B", candidates: ["X9", "Y9"], state: "success_with_candidates" },
];

/** 一条品牌冲突、一条同物异码。带 confirmed：单例候选要人工确认才产出。 */
const DECISIONS = [
  { case_id: "A", input: { brand: "甲牌", name: "甲类" }, candidates: ["C009", "C001"], selected: "C001", selected_facts: { brand: "乙牌", name: "甲类" }, confirmed: true },
  { case_id: "B", input: { brand: "", name: "乙类" }, candidates: ["C008", "C002"], selected: "C002", corrected_from: "C008", selected_facts: { brand: "", name: "乙类" }, confirmed: true },
];

const COLUMNS = [{ name: "通用栏", template: "product_basic", contributors: ["zhang"], reviewers: ["wiki"], category: "*" }];
const WORKSPACE = { users: { zhang: {}, wiki: {} }, groups: [] };

test("证据包: 给全输入时四条基准都完成，六个文件齐", () => {
  const root = tmp();
  const truthRoot = path.join(root, "_truth");
  corpus(root, truthRoot);
  const pack = buildDeliveryPack({
    root, truthRoot, runs: RUNS, version: VERSION,
    decisions: DECISIONS, columns: COLUMNS, workspace: WORKSPACE, workflowMap: { A: "WF-901" },
  });
  assert.deepEqual(Object.keys(pack.files).sort(), ["00-README.md", "D1-任务贯通.md", "D2-回归表.md", "D3-裁定记录.md", "D4-栏目说明.md", "metrics.md"]);
  assert.equal(pack.status.D1, "ok");
  assert.equal(pack.status.D2, "ok");
  assert.equal(pack.status.D3, "ok");
  assert.equal(pack.status.D4, "ok");

  assert.match(pack.files["00-README.md"], /D1 任务贯通 \| 完成/);
  assert.match(pack.files["D1-任务贯通.md"], /WF-901（生产工作流 ID）/);
  assert.match(pack.files["D2-回归表.md"], /同物/);
  assert.match(pack.files["D2-回归表.md"], /编码/);
  assert.match(pack.files["D3-裁定记录.md"], /品牌冲突/);
  assert.match(pack.files["D3-裁定记录.md"], /同物异码/);
  assert.match(pack.files["D3-裁定记录.md"], /甲牌/);
  assert.match(pack.files["D4-栏目说明.md"], /通用栏/);
  assert.match(pack.files["D4-栏目说明.md"], /校验通过/);
  assert.match(pack.files["metrics.md"], /合计 14 条/);
});

test("证据包: 缺决策、栏目、任务号时仍出骨架，把缺口写明而不是假装完成", () => {
  const root = tmp();
  const truthRoot = path.join(root, "_truth");
  corpus(root, truthRoot);
  const pack = buildDeliveryPack({ root, truthRoot, runs: RUNS, version: VERSION });
  assert.equal(pack.status.D1, "partial", "没有任务号 → 部分");
  assert.equal(pack.status.D3, "missing");
  assert.equal(pack.status.D4, "missing");
  assert.match(pack.files["D1-任务贯通.md"], /交接包未给工作流 ID/);
  assert.match(pack.files["D3-裁定记录.md"], /缺口：决策记录里没有这一类样例/);
  assert.match(pack.files["D4-栏目说明.md"], /缺口：没给 `--columns`/);
});

test("证据包: 只给一类裁定时是部分完成，缺的那条明说", () => {
  const root = tmp();
  const truthRoot = path.join(root, "_truth");
  corpus(root, truthRoot);
  const pack = buildDeliveryPack({
    root, truthRoot, runs: RUNS, version: VERSION, decisions: [DECISIONS[0]], columns: COLUMNS, workspace: WORKSPACE,
  });
  assert.equal(pack.status.D3, "partial");
  assert.match(pack.files["00-README.md"], /部分（只有一条）/);
});

test("证据包: 写盘后文件都在，内容可读", () => {
  const root = tmp();
  const truthRoot = path.join(root, "_truth");
  corpus(root, truthRoot);
  const pack = buildDeliveryPack({ root, truthRoot, runs: RUNS, version: VERSION, decisions: DECISIONS, columns: COLUMNS, workspace: WORKSPACE, workflowMap: { A: "WF-1" } });
  const out = path.join(root, "pack");
  const written = writeDeliveryPack(pack, out);
  assert.equal(written.length, 6);
  for (const f of written) assert.ok(fs.readFileSync(f, "utf8").length > 50, f);
});

test("证据包: 裁定挑选按类型分开，同一批决策能各挑一条", () => {
  const { brand, recode } = pickRulings(DECISIONS);
  assert.equal(brand.caseId, "A");
  assert.equal(recode.caseId, "B");
  assert.equal(pickRulings([]).brand, null);
});

test("证据包: D3 把候选链到根里已有的卡，找到给路径与审核状态，找不到就说需新写", () => {
  const root = tmp();
  const truthRoot = path.join(root, "_truth");
  corpus(root, truthRoot);
  // 一张别名卡：alias 写「甲牌」；一张类目卡：category 写「甲类」
  put(root, "knowledge/alias-a.md", [
    "---", "entry_kind: knowledge", "review_status: approved", "column: 通用栏",
    "relation_type: exact", "relation_target: products/001.md", "alias: 甲牌", "---", "",
    "# 别名卡", "", "甲牌就是商品一那个牌子。", "",
  ].join("\n"));
  put(root, "knowledge/cat-a.md", [
    "---", "entry_kind: knowledge", "review_status: draft", "category: 甲类", "---", "",
    "# 类目卡", "", "甲类通常选乙牌。", "",
  ].join("\n"));

  const pack = buildDeliveryPack({
    root, truthRoot, runs: RUNS, version: VERSION,
    decisions: DECISIONS, columns: COLUMNS, workspace: WORKSPACE, taskMap: { A: "T1" },
  });
  const d3 = pack.files["D3-裁定记录.md"];
  assert.match(d3, /对应知识卡/);
  assert.match(d3, /knowledge\/alias-a\.md（approved，既有知识卡）/, "品牌候选应链到既有别名卡");
  assert.match(d3, /追溯：本批/);
});

test("证据包: 候选没有对应卡时明确写「需新写」，不装作链上了", () => {
  const root = tmp();
  const truthRoot = path.join(root, "_truth");
  corpus(root, truthRoot);
  const pack = buildDeliveryPack({
    root, truthRoot, runs: RUNS, version: VERSION,
    decisions: DECISIONS, columns: COLUMNS, workspace: WORKSPACE,
  });
  assert.match(pack.files["D3-裁定记录.md"], /无对应卡，需新写/);
});

test("证据包: 别名卡整串叫法、关系卡按目标码，都能被 D3 认出来", () => {
  const root = tmp();
  const truthRoot = path.join(root, "_truth");
  corpus(root, truthRoot);
  // 整串别名的卡：alias 是一整串叫法
  put(root, "knowledge/alias-whole.md", [
    "---", "entry_kind: knowledge", "review_status: draft",
    "alias: 甲类,甲牌", "relation_type: exact", "relation_target: products/001.md", "---", "",
    "# 整串叫法", "", "整串。", "",
  ].join("\n"));
  // 关系卡：卡上没有码，但 relation_target 指向 C002 的商品
  put(root, "knowledge/recode-c002.md", [
    "---", "entry_kind: knowledge", "review_status: draft",
    "relation_type: recode", "relation_target: products/002.md", "---", "",
    "# 同物异码卡", "", "旧码与新码是同一件。", "",
  ].join("\n"));

  const decisions = [
    { case_id: "Z1", input: { brand: "甲类,甲牌", name: "甲类" }, candidates: ["C001"], selected: "C001", selected_facts: { brand: "乙牌", name: "甲类" }, confirmed: true },
    { case_id: "Z2", input: { brand: "", name: "乙类" }, candidates: ["C008"], selected: "C002", corrected_from: "C008", selected_facts: { brand: "", name: "乙类" }, confirmed: true },
  ];
  const pack = buildDeliveryPack({ root, truthRoot, runs: RUNS, version: VERSION, decisions, columns: COLUMNS, workspace: WORKSPACE });
  const d3 = pack.files["D3-裁定记录.md"];
  assert.match(d3, /alias-whole\.md/, "整串叫法应命中别名卡");
  assert.match(d3, /recode-c002\.md/, "关系卡应按目标码被认出");
});

test("证据包: D1 只给业务任务号时标部分，并注明不是生产工作流 ID", () => {
  const root = tmp();
  const truthRoot = path.join(root, "_truth");
  corpus(root, truthRoot);
  const pack = buildDeliveryPack({
    root, truthRoot, runs: RUNS, version: VERSION,
    decisions: DECISIONS, columns: COLUMNS, workspace: WORKSPACE, taskMap: { A: "TASK-777" },
  });
  assert.equal(pack.status.D1, "partial", "任务号不等于生产工作流 ID");
  assert.match(pack.files["D1-任务贯通.md"], /TASK-777（业务任务号，不是生产工作流 ID）/);
  assert.match(pack.files["00-README.md"], /部分（缺：生产工作流 ID）/);

  // 给了生产工作流 ID 才算完成。
  const ok = buildDeliveryPack({
    root, truthRoot, runs: RUNS, version: VERSION,
    decisions: DECISIONS, columns: COLUMNS, workspace: WORKSPACE,
    taskMap: { A: "TASK-777" }, workflowMap: { A: "WF-777" },
  });
  assert.equal(ok.status.D1, "ok");
  assert.match(ok.files["D1-任务贯通.md"], /WF-777（生产工作流 ID）/);
});

test("证据包: D1 带决策段；版本齐全时不标缺", () => {
  const root = tmp();
  const truthRoot = path.join(root, "_truth");
  corpus(root, truthRoot);
  const pack = buildDeliveryPack({
    root, truthRoot, runs: RUNS, version: VERSION,
    decisions: DECISIONS, columns: COLUMNS, workspace: WORKSPACE, workflowMap: { A: "WF-1" },
  });
  const d1 = pack.files["D1-任务贯通.md"];
  assert.match(d1, /\| 决策 \| 选码 C001/, "决策段要列出选码");
  assert.match(d1, /确认 是/);
  assert.equal(/缺：/.test(d1), false, "四段版本齐全时不该标缺");
});

test("证据包: D3 区分既有知识卡与候选草稿", () => {
  const root = tmp();
  const truthRoot = path.join(root, "_truth");
  corpus(root, truthRoot);
  // 根里只有一张由候选写出的草稿（event: knowledge_candidate），没有既有别名卡
  put(root, "ingest/knowledge/draft.md", [
    "---", "entry_kind: knowledge", "review_status: draft", "event: knowledge_candidate",
    "alias: 甲牌", "relation_type: exact", "relation_target: products/001.md", "---", "",
    "# 候选草稿", "", "内容。", "",
  ].join("\n"));
  const pack = buildDeliveryPack({
    root, truthRoot, runs: RUNS, version: VERSION,
    decisions: DECISIONS, columns: COLUMNS, workspace: WORKSPACE,
  });
  const d3 = pack.files["D3-裁定记录.md"];
  assert.match(d3, /ingest\/knowledge\/draft\.md（draft，候选草稿）/, "草稿要标成候选草稿");
  assert.match(d3, /只链到\*\*候选草稿\*\*/, "追溯汇总要分开统计");
});

test("证据包: D4 带说明材料声明；有类目特殊栏目时给出数据来源与审核责任", () => {
  const root = tmp();
  const truthRoot = path.join(root, "_truth");
  corpus(root, truthRoot);
  const cols = [
    { name: "通用栏", template: "product_basic", contributors: ["zhang"], reviewers: ["wiki"], category: "*" },
    { name: "虚构类目栏", template: "category_special", contributors: ["zhang"], reviewers: ["wiki"], category: "虚构类目甲" },
  ];
  const pack = buildDeliveryPack({
    root, truthRoot, runs: RUNS, version: VERSION,
    decisions: DECISIONS, columns: cols, workspace: WORKSPACE,
  });
  const d4 = pack.files["D4-栏目说明.md"];
  assert.match(d4, /说明材料/, "要写明这只是说明材料");
  assert.match(d4, /不代表管理人已经说明过/);
  assert.match(d4, /## 类目特殊栏目的数据来源与审核责任/);
  assert.match(d4, /虚构类目栏/);
  assert.match(d4, /MPM 只读的编码、名称与层级/);
  assert.match(d4, /wiki/);

  // 只有 * 兜底栏时，明说没法讲这一节
  const onlyStar = buildDeliveryPack({
    root, truthRoot, runs: RUNS, version: VERSION,
    decisions: DECISIONS, columns: [cols[0]], workspace: WORKSPACE,
  });
  assert.match(onlyStar.files["D4-栏目说明.md"], /没有绑定具体类目的栏目/);
});

test("证据包: 生产版本是占位值时 D1 不标完成", () => {
  const root = tmp();
  const truthRoot = path.join(root, "_truth");
  corpus(root, truthRoot);
  const pack = buildDeliveryPack({
    root, truthRoot, runs: RUNS,
    version: { workflow: "待提供", knowledge: "待提供", product: "待提供", run_at: "待提供" },
    decisions: DECISIONS, columns: COLUMNS, workspace: WORKSPACE, workflowMap: { A: "WF-9" },
  });
  assert.equal(pack.status.D1, "partial", "占位版本不算生产版本");
  assert.match(pack.files["00-README.md"], /缺：生产版本（workflow、knowledge、product、run_at）/);
  assert.match(pack.files["D1-任务贯通.md"], /占位/);
});

test("证据包: 决策来自历史基线时，D1 写明不是采购确认", () => {
  const root = tmp();
  const truthRoot = path.join(root, "_truth");
  corpus(root, truthRoot);
  const baselineDecisions = DECISIONS.map(d => ({ ...d, confirmed: false, source: "baseline" }));
  const pack = buildDeliveryPack({
    root, truthRoot, runs: RUNS, version: VERSION,
    decisions: baselineDecisions, columns: COLUMNS, workspace: WORKSPACE, workflowMap: { A: "WF-1" },
  });
  const d1 = pack.files["D1-任务贯通.md"];
  assert.match(d1, /来源：历史基线（不是采购确认）/);
  assert.match(d1, /确认 否/);
});

test("证据包: 只有历史基线时 D3 不把它当成采购裁定", () => {
  const root = tmp();
  const truthRoot = path.join(root, "_truth");
  corpus(root, truthRoot);
  const baselineDecisions = DECISIONS.map(d => ({ ...d, confirmed: false, source: "baseline" }));
  const picked = pickRulings(baselineDecisions);
  assert.equal(picked.brand, null);
  assert.equal(picked.recode, null);
  assert.equal(picked.baselineOnly, true);

  // 即使误把基线标成已确认，也不能当成采购裁定。
  const mislabeled = DECISIONS.map(d => ({ ...d, confirmed: true, source: "baseline" }));
  assert.equal(pickRulings(mislabeled).brand, null);
  assert.equal(pickRulings(mislabeled).recode, null);

  const pack = buildDeliveryPack({
    root, truthRoot, runs: RUNS, version: VERSION,
    decisions: baselineDecisions, columns: COLUMNS, workspace: WORKSPACE, workflowMap: { A: "WF-1" },
  });
  assert.equal(pack.status.D3, "missing");
  const readme = pack.files["00-README.md"];
  assert.match(readme, /D3 裁定记录 \| 缺（只有历史基线，没有采购裁定）/);
  assert.equal(/D3 裁定记录 \| 完成/.test(readme), false);
  assert.equal(/D3 裁定记录 \| 部分（只有一条）/.test(readme), false);
  const d3 = pack.files["D3-裁定记录.md"];
  assert.match(d3, /只有历史基线/);
  assert.match(d3, /没有采购裁定/);
  assert.equal(d3.includes("| 采购选码 |"), false, "基线不能写进行名叫采购选码的样例");
  assert.equal(d3.includes("甲牌"), false);
});

test("证据包: 混合夹具里 D3 只挑采购裁定，不优先用前面的基线", () => {
  const root = tmp();
  const truthRoot = path.join(root, "_truth");
  corpus(root, truthRoot);
  const mixed = [
    { ...DECISIONS[0], confirmed: false, source: "baseline" },
    { ...DECISIONS[1], confirmed: false, source: "baseline" },
    {
      case_id: "C",
      input: { brand: "丙牌", name: "丙类" },
      candidates: ["C009", "C003"],
      selected: "C003",
      selected_facts: { brand: "丁牌", name: "丙类" },
      confirmed: true,
      source: "actual",
    },
    {
      case_id: "D",
      input: { brand: "", name: "丁类" },
      candidates: ["C008", "C004"],
      selected: "C004",
      corrected_from: "C008",
      selected_facts: { brand: "", name: "丁类" },
      confirmed: true,
      source: "actual",
    },
  ];
  const picked = pickRulings(mixed);
  assert.equal(picked.brand.caseId, "C");
  assert.equal(picked.recode.caseId, "D");
  const pack = buildDeliveryPack({
    root, truthRoot, runs: RUNS, version: VERSION,
    decisions: mixed, columns: COLUMNS, workspace: WORKSPACE, workflowMap: { A: "WF-1" },
  });
  assert.equal(pack.status.D3, "ok");
  const d3 = pack.files["D3-裁定记录.md"];
  assert.match(d3, /丙牌/);
  assert.match(d3, /C008 → C004/);
  assert.equal(d3.includes("甲牌"), false, "排在前面的基线品牌不该被挑成样例");
  assert.match(d3, /历史基线未列入下面的样例/);
  assert.match(pack.files["00-README.md"], /D3 裁定记录 \| 完成（两条）/);

  // 未确认的 actual 也不是裁定。
  const unconfirmed = mixed.map(d => d.source === "actual" ? { ...d, confirmed: false } : d);
  assert.equal(pickRulings(unconfirmed).brand, null);
  assert.equal(pickRulings(unconfirmed).recode, null);
});

test("证据包: 工作流 ID 写成占位时 D1 不标完成", () => {
  const root = tmp();
  const truthRoot = path.join(root, "_truth");
  corpus(root, truthRoot);
  for (const id of ["待提供", "待提供。", "N/A", "未提供", "（待提供）"]) {
    const pack = buildDeliveryPack({
      root, truthRoot, runs: RUNS, version: VERSION,
      decisions: DECISIONS, columns: COLUMNS, workspace: WORKSPACE,
      workflowMap: { A: id },
    });
    assert.equal(pack.status.D1, "partial", id);
    assert.match(pack.files["00-README.md"], /缺：生产工作流 ID/);
    const d1 = pack.files["D1-任务贯通.md"];
    assert.match(d1, /占位，不是生产工作流 ID/);
    assert.equal(d1.includes("（生产工作流 ID）"), false, id);
  }
});

test("证据包: 版本换一种占位写法时 D1 仍不标完成", () => {
  const root = tmp();
  const truthRoot = path.join(root, "_truth");
  corpus(root, truthRoot);
  const placeholders = ["N/A", "n/a", "N.A.", "无", "暂无", "待部署负责人提供", "待提供。", "（待提供）", "暂无。"];
  for (const token of placeholders) {
    const pack = buildDeliveryPack({
      root, truthRoot, runs: RUNS,
      version: { workflow: token, knowledge: token, product: token, run_at: token },
      decisions: DECISIONS, columns: COLUMNS, workspace: WORKSPACE,
      workflowMap: { A: "WF-1" },
    });
    assert.equal(pack.status.D1, "partial", token);
    assert.match(pack.files["00-README.md"], /缺：生产版本（workflow、knowledge、product、run_at）/, token);
  }
  const one = buildDeliveryPack({
    root, truthRoot, runs: RUNS,
    version: { workflow: "wf-1", knowledge: "k-1", product: "待提供。", run_at: "2026-12-09T16:00" },
    decisions: DECISIONS, columns: COLUMNS, workspace: WORKSPACE,
    workflowMap: { A: "WF-1" },
  });
  assert.equal(one.status.D1, "partial");
  assert.match(one.files["00-README.md"], /缺：生产版本（product）/);
  assert.equal(/缺：生产版本（workflow/.test(one.files["00-README.md"]), false);
});

test("证据包: 真实的生产版本和工作流 ID 不会被当成占位", () => {
  const real = [
    "wf-1", "k-1", "p-1", "2026-12-09T16:00", "WF-901", "WF-ARBITRARY-123",
    "0.5.0-enterprise-preview", "2026-12-11T10:25:02+08:00", "release-2026.12",
    "v2.3.1", "未来实验室", "正式环境", "无印良品", "生产版本 2026-12",
  ];
  for (const s of real) assert.equal(isPlaceholderValue(s), false, s);
  const root = tmp();
  const truthRoot = path.join(root, "_truth");
  corpus(root, truthRoot);
  const pack = buildDeliveryPack({
    root, truthRoot, runs: RUNS,
    version: {
      workflow: "WF-ARBITRARY-123",
      knowledge: "0.5.0-enterprise-preview",
      product: "release-2026.12",
      run_at: "2026-12-11T10:25:02+08:00",
    },
    decisions: DECISIONS, columns: COLUMNS, workspace: WORKSPACE,
    workflowMap: { A: "WF-ARBITRARY-123" },
  });
  assert.equal(pack.status.D1, "ok");
  assert.equal(/缺：/.test(pack.files["D1-任务贯通.md"]), false);
});

test("证据包: 版本字段是空字符串时仍出包，并把版本标成缺失", () => {
  const root = tmp();
  const truthRoot = path.join(root, "_truth");
  corpus(root, truthRoot);
  const empty = { workflow: "", knowledge: "", product: "", run_at: "" };
  assert.throws(
    () => evaluate({ truthRoot, runs: RUNS, version: empty }),
    /版本号缺字段/,
    "评测命令缺版本仍然不出表",
  );
  const pack = buildDeliveryPack({
    root, truthRoot, runs: RUNS, version: empty,
    decisions: DECISIONS, columns: COLUMNS, workspace: WORKSPACE,
    workflowMap: { A: "WF-1" },
  });
  assert.notEqual(pack.status.D1, "ok");
  assert.equal(pack.status.D1, "partial");
  assert.equal(pack.status.D2, "partial");
  assert.match(pack.files["00-README.md"], /缺：生产版本（workflow、knowledge、product、run_at）/);
  assert.match(pack.files["00-README.md"], /（缺）/);
  assert.match(pack.files["D1-任务贯通.md"], /缺：workflow、knowledge、product、run_at/);
  assert.match(pack.files["D2-回归表.md"], /没有用数据集编号、当前时间或其它假版本填上/);
  assert.match(pack.files["D2-回归表.md"], /同物/);
  assert.equal(pack.files["D2-回归表.md"].includes("2026-09-08"), false);

  const blankish = buildDeliveryPack({
    root, truthRoot, runs: RUNS,
    version: { workflow: "   ", knowledge: "", product: "p-1", run_at: "2026-12-09T16:00" },
    decisions: DECISIONS, workflowMap: { A: "WF-1" },
  });
  assert.equal(blankish.status.D1, "partial");
  assert.match(blankish.files["00-README.md"], /缺：生产版本（workflow、knowledge）/);

  const runsFile = path.join(root, "runs.json");
  fs.writeFileSync(runsFile, JSON.stringify({ runs: RUNS }));
  const out = path.join(root, "pack");
  const res = spawnSync(process.execPath, [
    PACK, "--root", root, "--truth", truthRoot, "--runs", runsFile,
    "--version", JSON.stringify(empty), "--out", out,
  ], { encoding: "utf8" });
  assert.equal(res.status, 0, res.stderr);
  const readme = fs.readFileSync(path.join(out, "00-README.md"), "utf8");
  assert.match(readme, /生产版本（workflow、knowledge、product、run_at）/);
  assert.match(readme, /版本字段为空，未填假版本/);
  assert.equal(/D1 任务贯通 \| 完成/.test(readme), false);
});
