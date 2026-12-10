import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkDecisionNote, DECISION_SECTIONS, DECISION_SUMMARY_RE } from "../engine/decision-rules.mjs";
import { runDoctor } from "../engine/core.mjs";

const EVALS = fileURLToPath(new URL("../evals/decision-writing/", import.meta.url));

function read(name) {
  return fs.readFileSync(path.join(EVALS, name), "utf8");
}

function tmpRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "duiying-doctor-"));
}

function put(root, rel, body) {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, body, "utf8");
}

const base = (over = {}) => {
  const head = [
    "---", "event: decision", "category: test/case", "date: 2026-12-10", "reversible: true", "---", "",
    `# ${over.summary ?? "决定：别名卡只做定向加分；因为：进查询词会带出无关条目"}`, "",
    "## 背景", over.background ?? "原来把别名当扩展词塞进查询，结果把无关条目带上来，命中反而变差。", "",
    "## 决定", over.decision ?? "检索词命中别名时只给目标条目定向加分，别名本身不进查询词。", "",
    "## 理由", over.reason ?? "别名进查询词会改变整个查询的语义，定向加分只影响目标那一条，其他条目次序不变。", "",
    "## 影响面", over.impact ?? "以后新增的别名卡只走加分路径；不许再改查询词拼接。", "",
    "## 什么时候用到", over.triggers ?? "- 改检索加分\n- 别名卡怎么用", "",
    "## 可逆性", over.reversible ?? "可逆：去掉加分逻辑即可恢复原排序。", "",
  ];
  return head.join("\n");
};

test("决策记录: 用例集全部符合预期（pass-* 通过、fail-* 被拦）", () => {
  const files = fs.readdirSync(EVALS).filter(f => f.endsWith(".md")).sort();
  assert.ok(files.length >= 10, "用例集至少 10 个");
  for (const f of files) {
    const issues = checkDecisionNote(read(f));
    if (f.startsWith("fail-")) assert.ok(issues.length > 0, `${f} 应该被拦`);
    else assert.equal(issues.length, 0, `${f} 应该通过：${JSON.stringify(issues)}`);
  }
});

test("决策记录: 检索键句式与长度是硬线", () => {
  assert.equal(checkDecisionNote(base()).length, 0);
  assert.ok(checkDecisionNote(base({ summary: "别名卡方案调整" })).some(i => i.rule === "R2"));
  assert.ok(checkDecisionNote(base({ summary: "决定：太短；因为：短" })).some(i => i.rule === "R3"));
  const long = "决定：" + "很长".repeat(18) + "；因为：" + "也很长".repeat(6);
  assert.ok(checkDecisionNote(base({ summary: long })).some(i => i.rule === "R3"));
  assert.match("决定：别名卡只做定向加分；因为：进查询词会带出无关条目", DECISION_SUMMARY_RE);
});

test("决策记录: 模糊词、具体日期、标签式摘要各拦各的", () => {
  assert.ok(checkDecisionNote(base({ summary: "决定：别名卡可能只做定向加分；因为：大概更好" })).some(i => i.rule === "R4"));
  assert.ok(checkDecisionNote(base({ summary: "决定：2026-12-10 别名卡只做定向加分；因为：进查询词会带出无关条目" })).some(i => i.rule === "R5"));
});

test("决策记录: 六段缺一不可，理由不能抄决定", () => {
  const missing = DECISION_SECTIONS.map(s => `## ${s}`).filter(s => !s.includes("理由"));
  const text = [
    "---", "event: decision", "category: test/case", "date: 2026-12-10", "---", "",
    "# 决定：别名卡只做定向加分；因为：进查询词会带出无关条目", "",
    ...missing.map(s => `${s}\n内容。`), "",
  ].join("\n");
  assert.ok(checkDecisionNote(text).some(i => i.rule === "R6" && i.message.includes("理由")));

  const same = base({ reason: "检索词命中别名时只给目标条目定向加分，别名本身不进查询词。" });
  assert.ok(checkDecisionNote(same).some(i => i.rule === "R7"));
});

test("决策记录: 空壳正文与空心段落会被拦", () => {
  const hollow = base({
    background: "略", decision: "略", reason: "略", impact: "略",
    triggers: "- 改检索加分", reversible: "略",
  });
  assert.ok(checkDecisionNote(hollow).some(i => i.rule === "R9"));
  assert.ok(checkDecisionNote(base({ impact: "无。" })).some(i => i.rule === "R12"));
});

test("决策记录: 触发场景要像问题，不要空话", () => {
  assert.ok(checkDecisionNote(base({ triggers: "- 关于别名卡的约定" })).some(i => i.rule === "R8"));
  assert.ok(checkDecisionNote(base({ triggers: "- 平时用\n- 需要的时候" })).some(i => i.rule === "R13"));
});

test("决策记录: 要点段若存在要 2–5 条", () => {
  const one = base().replace("## 背景", "## 要点\n- 只有一条\n\n## 背景");
  assert.ok(checkDecisionNote(one).some(i => i.rule === "R10"));
  const three = base().replace("## 背景", "## 要点\n- 一\n- 二\n- 三\n\n## 背景");
  assert.equal(checkDecisionNote(three).length, 0);
});

test("决策记录: frontmatter 三键与 event 受控", () => {
  const noCat = base().replace("category: test/case\n", "");
  assert.ok(checkDecisionNote(noCat).some(i => i.rule === "R1"));
  const wrongEvent = base().replace("event: decision", "event: meeting");
  assert.ok(checkDecisionNote(wrongEvent).some(i => i.rule === "R1"));
});

test("体检: 决策条目不合规会进 doctor 报告，合规的不报", () => {
  const root = tmpRoot();
  put(root, "decisions/good.md", base());
  put(root, "decisions/bad.md", read("fail-01-no-reason.md"));
  const r = runDoctor([root]);
  assert.ok(Array.isArray(r.summaryQuality), "有决策条目时应给出 summaryQuality");
  assert.ok(r.summaryQuality.length > 0);
  assert.equal(r.summaryQuality.every(x => x.rel === "decisions/bad.md"), true, "只报不合规那条");
  assert.ok(r.report.some(x => x.type === "summary_quality"));
  assert.ok(r.report.filter(x => x.type === "summary_quality").every(x => x.file === "decisions/bad.md"));
});

test("体检: 库里没有决策条目时不加任何字段（与原来逐字段一致）", () => {
  const root = tmpRoot();
  put(root, "note.md", "# 普通记忆\n\n内容。\n");
  const r = runDoctor([root]);
  assert.equal("summaryQuality" in r, false);
  assert.equal(r.report.some(x => x.type === "summary_quality"), false);
});
