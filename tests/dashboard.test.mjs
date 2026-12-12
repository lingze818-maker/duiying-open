import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import {
  listRounds, parseStatuses, parseFraction, parseRegression, parseMetrics, readRound, readMemoryRecall, diffRounds, buildView,
} from "../extensions/dashboard/engine/rounds.mjs";
import { renderPage, createServer, pageToken } from "../extensions/dashboard/server.mjs";

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "duiying-dash-"));
}

function put(dir, rel, body) {
  const abs = path.join(dir, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, body, "utf8");
}

const README = [
  "| 基准 | 状态 | 说明 |",
  "|---|---|---|",
  "| D1 任务贯通 | 部分（缺：生产工作流 ID、生产版本（workflow、knowledge、product、run_at）） | 用生产工作流 ID 与生产版本串输入→召回→决策 |",
  "| D2 回归表 | 完成 | 见 D2-回归表.md |",
  "| D3 裁定记录 | 部分（只有一条） | 品牌冲突 + 同物异码各一条 |",
  "| D4 栏目说明 | 完成 | 栏目/模板/人 + 状态 + 归属 + 异常 |",
].join("\n");

const D2 = [
  "| 口径 | Top1 | Top5 |",
  "|---|---|---|",
  "| 编码 | 10/240（4.2%） | 13/240（5.4%） |",
  "| 同物 | 10/240（4.2%） | 13/240（5.4%） |",
  "",
  "- 覆盖率 135/256（52.7%）",
].join("\n");

const METRICS = [
  "| 编号 | 组 | 指标 | 值 | 达标线 | 状态 | 说明 |",
  "|---|---|---|---|---|---|---|",
  "| S1 | 召回 | 同物 Top1 | 108/240（45.0%） | ≥ 65% | 未达标 |  |",
  "| S3 | 召回 | 召回覆盖率 | 254/256（99.2%） | ≥ 90% | 达标 |  |",
  "| E1 | 工程 | 检索 P95 延迟（ms） | — | — | 缺数据 | 计时样本少于 5 个 |",
].join("\n");

function roundDir(root, name, { readme = README, d2 = D2, metrics = METRICS, manifest = null } = {}) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  if (readme) put(dir, "00-README.md", readme);
  if (d2) put(dir, "D2-回归表.md", d2);
  if (metrics) put(dir, "metrics.md", metrics);
  if (manifest) put(dir, "round.json", JSON.stringify(manifest));
  return dir;
}

test("可视化: 解析四条状态、回归与指标，数字照原文", () => {
  const dir = roundDir(tmp(), "2026-12-11T1430");
  const r = readRound(dir);
  assert.equal(r.statuses.length, 4);
  assert.equal(r.statuses[0].code, "D1");
  assert.match(r.statuses[0].state, /^部分/);
  assert.equal(r.statuses[1].state, "完成");
  assert.deepEqual(r.regression.code.top1, { hit: 10, total: 240, pct: 4.2 });
  assert.deepEqual(r.regression.coverage, { hit: 135, total: 256, pct: 52.7 });
  assert.equal(r.metrics.length, 3);
  assert.equal(r.metrics[2].status, "缺数据");
});

test("可视化: 固定读最新一轮；有上一轮才算变化", () => {
  const root = tmp();
  roundDir(root, "2026-12-11T1000", { d2: [
    "| 口径 | Top1 | Top5 |", "|---|---|---|",
    "| 编码 | 8/240（3.3%） | 10/240（4.2%） |", "| 同物 | 8/240（3.3%） | 10/240（4.2%） |",
  ].join("\n") });
  roundDir(root, "2026-12-11T1430");
  const v = buildView(root);
  assert.equal(v.current.id, "2026-12-11T1430");
  assert.equal(v.previous.id, "2026-12-11T1000");
  assert.deepEqual(v.diff.code.top1, { hit: 2, total: 0, pct: 0.9 });
  assert.equal(v.total, 2);
});

test("可视化: 只有一轮时不编对比", () => {
  const root = tmp();
  roundDir(root, "2026-12-11T1430");
  const v = buildView(root);
  assert.equal(v.previous, null);
  assert.equal(v.diff, null);
  assert.match(renderPage(v), /没有上一轮，所以不做对比/);
});

test("可视化: 缺件就标未提供，不补默认值", () => {
  const root = tmp();
  roundDir(root, "2026-12-11T1430", { metrics: null });
  const r = readRound(path.join(root, "2026-12-11T1430"));
  assert.equal(r.present.metrics, false);
  assert.equal(r.metrics.length, 0);
  const html = renderPage(buildView(root));
  assert.match(html, /没有 metrics\.md，14 条指标未提供/);
});

test("可视化: 来源未标明时不写成生产结果", () => {
  const root = tmp();
  roundDir(root, "2026-12-11T1430");
  assert.match(renderPage(buildView(root)), /来源未标明/);
});

test("可视化: 标了历史基线就写明不是本轮生产推荐，也不是线上召回率", () => {
  const root = tmp();
  roundDir(root, "2026-12-11T1430", { manifest: { source: "baseline", note: "交接库导入" } });
  const html = renderPage(buildView(root));
  assert.match(html, /历史基线候选，不是本轮生产推荐/);
  assert.match(html, /不是当前线上召回率/);
});

test("可视化: 页面写明 D4 只是说明材料、口径分开、只读", () => {
  const root = tmp();
  roundDir(root, "2026-12-11T1430");
  const html = renderPage(buildView(root));
  assert.match(html, /不代表 Wiki 管理人已经说明过/);
  assert.match(html, /两套口径/);
  assert.match(html, /本页只读/);
  assert.match(html, /四条完成条件缺一不算交付/);
});

test("可视化: 状态变化单独列出", () => {
  const root = tmp();
  roundDir(root, "2026-12-11T1000", { readme: README.replace("| D3 裁定记录 | 部分（只有一条） |", "| D3 裁定记录 | 缺（没给决策记录） |") });
  roundDir(root, "2026-12-11T1430");
  const v = buildView(root);
  const ch = v.diff.statusChanges.find(c => c.code === "D3");
  assert.ok(ch);
  assert.match(ch.from, /缺/);
  assert.match(ch.to, /部分/);
});

test("可视化: HTTP 只读——GET 200，POST 405", async () => {
  const root = tmp();
  roundDir(root, "2026-12-11T1430");
  const server = createServer({ roundsDir: root, port: 0 });
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}/`;
  const get = await fetch(base);
  assert.equal(get.status, 200);
  assert.match(await get.text(), /对影 · 能力现状/);
  const post = await fetch(base, { method: "POST" });
  assert.equal(post.status, 405);
  await new Promise(r => server.close(r));
});

function memoryLine(html) {
  return html.match(/<p class="memory-recall">([^<]*)<\/p>/)?.[1] ?? "";
}

test("可视化: 记忆可解释召回没数据时单独一行标未测，不拿商品编码的数", () => {
  const root = tmp();
  const d2 = `${D2}\n| 记忆可解释召回 | 10/240（4.2%） | 13/240（5.4%） |`;
  roundDir(root, "2026-12-11T1430", { d2 });
  const round = readRound(path.join(root, "2026-12-11T1430"));
  assert.equal(round.regression.code.top1.hit, 10);
  assert.deepEqual(round.memoryRecall, { status: "未测", text: "" });
  const html = renderPage(buildView(root));
  const line = memoryLine(html);
  assert.equal(line, "记忆可解释召回：未测");
  assert.doesNotMatch(line, /[0-9]/);
  assert.equal(html.includes("<td>记忆可解释召回"), false);
  assert.match(html, /<td>编码<\/td><td>10\/240（4\.2%）<\/td>/);
  const heading = html.indexOf("商品侧");
  const tableEnd = html.indexOf("</table>", heading);
  assert.ok(heading > 0 && tableEnd > heading);
  assert.ok(html.indexOf('<p class="memory-recall">') > tableEnd);
});

test("可视化: 记忆可解释召回只认单独的记录，原文照显示", () => {
  const root = tmp();
  const dir = roundDir(root, "2026-12-11T1430");
  assert.deepEqual(readMemoryRecall(dir), { status: "未测", text: "" });
  const before = pageToken(buildView(root));
  put(dir, "memory-recall.md", "未提供\n");
  assert.notEqual(pageToken(buildView(root)), before);
  let html = renderPage(buildView(root));
  assert.equal(memoryLine(html), "记忆可解释召回：未提供");
  assert.doesNotMatch(memoryLine(html), /[0-9]/);
  put(dir, "memory-recall.md", "夹具单独记录\n不是编码表里的数");
  html = renderPage(buildView(root));
  assert.equal(memoryLine(html), "记忆可解释召回：夹具单独记录 不是编码表里的数");
  assert.match(html, /<td>编码<\/td><td>10\/240（4\.2%）<\/td>/);
  assert.equal(html.includes("<td>夹具单独记录"), false);
});

function scriptOf(html) {
  const found = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(found, "页面应带上自己跟随最新一轮的脚本");
  return found[1];
}

async function followOnce(html, nextHtml) {
  let reloaded = false;
  let pending;
  const sandbox = vm.createContext({
    location: { reload() { reloaded = true; } },
    fetch: async (url, opts) => {
      assert.equal(url, "/");
      assert.equal(opts && opts.cache, "no-store");
      return { ok: true, text: async () => nextHtml };
    },
    setInterval(fn) { pending = fn(); return 0; },
    RegExp,
  });
  vm.runInContext(scriptOf(html), sandbox);
  await pending;
  return reloaded;
}

test("可视化: 已打开的页面在新一轮写入后自己换，不必人手刷新", async () => {
  const root = tmp();
  roundDir(root, "2026-12-11T1430");
  const server = createServer({ roundsDir: root, port: 0 });
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}/`;
  const first = await (await fetch(base)).text();
  assert.match(first, /2026-12-11T1430/);
  assert.match(first, /<!--round-token:[0-9a-f]{20}-->/);
  assert.match(first, /setInterval\(look, 1000\)/);
  assert.doesNotMatch(scriptOf(first), /POST|PUT|DELETE/);
  assert.equal(await followOnce(first, first), false);
  roundDir(root, "2026-12-11T1600");
  const second = await (await fetch(base)).text();
  assert.match(second, /2026-12-11T1600/);
  assert.notEqual(pageToken(buildView(root)), first.match(/<!--round-token:([0-9a-f]+)-->/)[1]);
  assert.equal(await followOnce(first, second), true);
  const empty = renderPage({ error: "没有轮次目录：/tmp/none" });
  assert.match(empty, /<!--round-token:[0-9a-f]{20}-->/);
  assert.equal(await followOnce(empty, second), true);
  await new Promise(r => server.close(r));
});

test("可视化: 刷新读到的是最新一轮（新轮次写进去后立刻变）", async () => {
  const root = tmp();
  roundDir(root, "2026-12-11T1430");
  const server = createServer({ roundsDir: root, port: 0 });
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}/`;
  assert.match(await (await fetch(base)).text(), /2026-12-11T1430/);
  roundDir(root, "2026-12-11T1600");
  assert.match(await (await fetch(base)).text(), /2026-12-11T1600/);
  await new Promise(r => server.close(r));
});
