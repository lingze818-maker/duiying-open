import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runColumnDrill, renderColumnDrill } from "../scripts/column-drill.mjs";

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "duiying-coldrill-"));
}

function setup({ withCategory = true } = {}) {
  const root = tmp();
  const dir = tmp();
  const head = ["---", "entry_kind: knowledge", "review_status: approved", withCategory ? "category: 虚构类目" : "", "---", "", "# 一张知识卡", "", "内容。"].filter(l => l !== "").join("\n");
  fs.mkdirSync(path.join(root, "knowledge"), { recursive: true });
  fs.writeFileSync(path.join(root, "knowledge", "k1.md"), head, "utf8");
  const cfg = path.join(dir, "columns.json");
  fs.writeFileSync(cfg, JSON.stringify({
    columns: [{ name: "通用栏", template: "product_basic", contributors: ["zhang"], reviewers: ["wiki"], category: "*" }],
  }), "utf8");
  const ws = path.join(dir, "workspace.json");
  fs.writeFileSync(ws, JSON.stringify({ users: { zhang: {}, wiki: {} }, groups: [] }), "utf8");
  return { root, cfg, ws };
}

test("栏目演练: 六步都能走通（校验→归属→快照→回滚→回填→异常）", () => {
  const { root, cfg, ws } = setup();
  const r = runColumnDrill({ root, configFile: cfg, workspaceFile: ws, reviewedBy: "wiki" });
  assert.ok(!r.error, r.error);
  assert.equal(r.steps.length, 6);
  const byName = Object.fromEntries(r.steps.map(s => [s.name, s]));
  for (const name of ["配置校验", "卡片能归到栏目", "批准并留快照", "快照可回滚", "回填栏目归属", "类目异常可查"]) {
    assert.equal(byName[name].ok, true, `${name}：${byName[name].detail}`);
  }
  assert.match(byName["批准并留快照"].detail, /-v1\.md/);
  assert.match(byName["快照可回滚"].detail, /回到第 1 版/);
  assert.equal(r.tally.done, 1);
});

test("栏目演练: 配置坏了第一步就断，不往下跑", () => {
  const { root, cfg, ws } = setup();
  fs.writeFileSync(cfg, JSON.stringify({ columns: [{ name: "坏栏", template: "nope", contributors: [], reviewers: [] }] }), "utf8");
  const r = runColumnDrill({ root, configFile: cfg, workspaceFile: ws });
  const first = r.steps.find(s => s.name === "配置校验");
  assert.equal(first.ok, false);
  assert.match(renderColumnDrill(r), /断在这/);
});

test("栏目演练: 卡片没有 category 时「归属」这一步断开", () => {
  const { root, cfg, ws } = setup({ withCategory: false });
  const r = runColumnDrill({ root, configFile: cfg, workspaceFile: ws });
  const step = r.steps.find(s => s.name === "卡片能归到栏目");
  assert.equal(step.ok, false);
  assert.match(step.detail, /没有带 category/);
});

test("栏目演练: 没有栏目配置直接报错", () => {
  const r = runColumnDrill({ root: tmp(), configFile: "" });
  assert.match(r.error, /没有栏目配置/);
  assert.match(renderColumnDrill(r), /没有栏目配置/);
});

test("栏目演练: 记录带表格与最终统计，并写明不替代管理人讲流程", () => {
  const { root, cfg, ws } = setup();
  const md = renderColumnDrill(runColumnDrill({ root, configFile: cfg, workspaceFile: ws }));
  assert.match(md, /^# 栏目流程演练$/m);
  assert.match(md, /\| 步 \| 结果 \| 说明 \|/);
  assert.match(md, /栏目 1 个/);
  assert.match(md, /不替代 Wiki 管理人/);
});
