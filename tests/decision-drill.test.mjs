import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runDrill, renderDrill } from "../scripts/decision-drill.mjs";

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "duiying-drill-"));
}

/** 两条裁定：一条品牌冲突、一条同物异码，都带 confirmed（单例候选要人工确认才产出）。 */
const DECISIONS = [
  {
    case_id: "D-001",
    input: { brand: "甲牌", name: "靠尺", category: "尺类" },
    candidates: ["C009", "C001"],
    selected: "C001",
    selected_facts: { brand: "乙牌", name: "靠尺", category: "尺类" },
    confirmed: true,
  },
  {
    case_id: "D-002",
    input: { brand: "", name: "润滑油", category: "油类" },
    candidates: ["C008"],
    selected: "C002",
    corrected_from: "C008",
    selected_facts: { brand: "", name: "润滑油 46#", category: "油类" },
    confirmed: true,
  },
];

function seed(root) {
  // 商品条目：让别名/同物候选能挂上目标
  const dir = path.join(root, "products");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "001.md"), "---\nentry_kind: product\nmaterial_code: C001\n---\n\n# 靠尺\n\n商品。\n", "utf8");
  fs.writeFileSync(path.join(dir, "002.md"), "---\nentry_kind: product\nmaterial_code: C002\n---\n\n# 润滑油 46#\n\n商品。\n", "utf8");
}

test("演练: 两条裁定能把闭环跑通，草稿审核后状态可查", () => {
  const root = tmp();
  seed(root);
  const r = runDrill({ root, decisions: DECISIONS, reviewedBy: "drill" });
  assert.ok(!r.error, r.error);
  assert.equal(r.steps.length, 5);
  const byName = Object.fromEntries(r.steps.map(s => [s.name, s]));
  assert.equal(byName["生成知识候选"].ok, true, byName["生成知识候选"].detail);
  assert.equal(byName["写成草稿"].ok, true, byName["写成草稿"].detail);
  assert.equal(byName["审核通过"].ok, true, byName["审核通过"].detail);
  assert.equal(byName["状态可查"].ok, true);
  assert.equal(r.knowledge.statuses.approved > 0, true, "审核后应有生效卡");
  // 生效卡能被检索提起
  assert.equal(byName["生效后能被检索到"].ok, true, byName["生效后能被检索到"].detail);
});

test("演练: 没有裁定就直接说缺什么", () => {
  const r = runDrill({ root: tmp(), decisions: [] });
  assert.match(r.error, /没有裁定/);
  assert.match(renderDrill(r), /没有裁定/);
});

test("演练: 证据不足时第一步就断，不假装走通", () => {
  const root = tmp();
  seed(root);
  const thin = [{ case_id: "D-003", input: { brand: "甲牌", name: "靠尺" }, candidates: ["C001"], selected: "C001", selected_facts: { brand: "乙牌", name: "靠尺" }, confirmed: false }];
  const r = runDrill({ root, decisions: thin });
  const first = r.steps.find(s => s.name === "生成知识候选");
  assert.equal(first.ok, false, "单例未确认不产候选");
  assert.match(renderDrill(r), /断在这/);
});

test("演练: 记录带表格与最终状态，不写结论", () => {
  const root = tmp();
  seed(root);
  const md = renderDrill(runDrill({ root, decisions: DECISIONS }));
  assert.match(md, /^# 决策闭环演练$/m);
  assert.match(md, /\| 步 \| 结果 \| 说明 \|/);
  assert.match(md, /知识卡最终状态/);
  assert.match(md, /不替代真人裁定/);
});

test("演练: 未挂上目标的草稿跳过审核，不混进生效卡", () => {
  const root = tmp(); // 不 seed：没有任何商品条目
  const r = runDrill({ root, decisions: DECISIONS });
  const approve = r.steps.find(s => s.name === "审核通过");
  assert.match(approve.detail, /跳过审核/);
});
