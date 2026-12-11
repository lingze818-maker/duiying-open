#!/usr/bin/node
/** engine/ingest.test.js — 多前端写入协议测试（node --test 零依赖） */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ingest } from "./ingest.mjs";
import { search } from "./core.mjs";
import { isSameItemRelation, RELATION_TYPES as DECLARED_TYPES } from "./lib.mjs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const CLI = fileURLToPath(new URL("./ingest.mjs", import.meta.url));

function tmpRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "duiying-ingest-"));
}

test("模式 A：content 落盘灌库——文件生成、frontmatter 齐、可被检索命中", () => {
  const root = tmpRoot();
  const r = ingest({
    root,
    channel: "zcode",
    summary: "数据库选型定为 SQLite 起步",
    content: "讨论记录：单机部署零运维，量级到了再换 Postgres。",
    event: "decision",
    ingested_at: "2026-10-18 15:30:00",
  });
  assert.equal(r.mode, "inline");
  assert.ok(fs.existsSync(r.file));
  const md = fs.readFileSync(r.file, "utf8");
  assert.ok(md.includes("channel: zcode"));
  assert.ok(md.includes("event: decision"));
  assert.ok(md.includes("ingested_at: 2026-10-18 15:30:00"));
  assert.ok(md.includes("# 数据库选型定为 SQLite 起步"));
  // 检索命中（同根搜「SQLite」应命中 ingest 条目）
  const s = search({ roots: [root], keywords: ["SQLite"], limit: 5 });
  assert.ok(s.results.some(x => x.title.includes("SQLite")), "ingest 条目应可检索");
});

test("模式 B：source_path 路径标记——薄条目只含指针", () => {
  const root = tmpRoot();
  const original = path.join(root, "elsewhere", "long-doc.md");
  fs.mkdirSync(path.dirname(original), { recursive: true });
  fs.writeFileSync(original, "# 长文正文", "utf8");
  const r = ingest({
    root,
    channel: "codex",
    summary: "长文决策记录（原文在别处）",
    source_path: original,
    ingested_at: "2026-10-18 15:30:00",
  });
  assert.equal(r.mode, "reference");
  assert.equal(r.warnings.length, 0);
  const md = fs.readFileSync(r.file, "utf8");
  assert.ok(md.includes(`source_path: ${original}`));
  assert.ok(md.includes("原文未落库"));
});

test("校验：缺 summary 报错（摘要谁灌的谁写）", () => {
  const r = ingest({ root: tmpRoot(), channel: "zcode", content: "x" });
  assert.match(r.error, /summary/);
});

test("校验：content 与 source_path 二选一", () => {
  const root = tmpRoot();
  let r = ingest({ root, channel: "zcode", summary: "s" });
  assert.match(r.error, /至少给一个/);
  r = ingest({ root, channel: "zcode", summary: "s", content: "a", source_path: "b" });
  assert.match(r.error, /二选一/);
});

test("校验：channel 缺失报错", () => {
  const r = ingest({ root: tmpRoot(), summary: "s", content: "x" });
  assert.match(r.error, /channel/);
});

test("安全：channel 路径穿越被清洗（../ 不逃出 ingest/）", () => {
  const root = tmpRoot();
  const r = ingest({ root, channel: "../../evil", summary: "越权尝试", content: "x" });
  const expected = path.join(root, "ingest");
  assert.ok(r.file.startsWith(expected), "写入必须落在 ingest/ 内");
  assert.ok(!r.file.includes(".."));
});

test("append-only：同一 slug 冲突时自动递增后缀", () => {
  const root = tmpRoot();
  const args = { root, channel: "zcode", summary: "同一条摘要", content: "v1", ingested_at: "2026-10-18 15:30:00" };
  const a = ingest(args);
  const b = ingest({ ...args, content: "v2" });
  const c = ingest({ ...args, content: "v3" });
  assert.notEqual(a.file, b.file);
  assert.notEqual(b.file, c.file);
  assert.ok(a.file.includes("-同一条摘要.md"));
  assert.ok(b.file.includes("-同一条摘要-2.md"));
  assert.ok(c.file.includes("-同一条摘要-3.md"));
});

test("超长摘要：标题行截断 40 字，正文保留全文，附 warning", () => {
  const root = tmpRoot();
  const long = "这是一条特别长的摘要用来测试标题截断逻辑".repeat(3);
  const r = ingest({ root, channel: "zcode", summary: long, content: "x" });
  assert.ok(r.warnings.some(w => w.includes("截断")));
  const md = fs.readFileSync(r.file, "utf8");
  const titleLine = md.split("\n").find(l => l.startsWith("# "));
  assert.ok(titleLine.replace("# ", "").length <= 40);
  assert.ok(md.includes(long), "正文应有完整摘要");
});

test("不存在的 source_path：仍写入但附 warning", () => {
  const root = tmpRoot();
  const r = ingest({ root, channel: "zcode", summary: "s", source_path: "D:/不存在的路径/x.md" });
  assert.equal(r.mode, "reference");
  assert.ok(r.warnings.some(w => w.includes("不存在")), r.warnings.join(" | "));
});

test("相对 source_path 只提示未校验，不报不存在", () => {
  const r = ingest({ root: tmpRoot(), channel: "zcode", summary: "s", source_path: "notes/missing.md" });
  assert.ok(r.warnings.some(w => w.includes("相对路径")));
  assert.equal(r.warnings.some(w => w.includes("不存在")), false);
});

test("source_path 换行被压成一行，不撑破 frontmatter", () => {
  const root = tmpRoot();
  const r = ingest({
    root, channel: "zcode", summary: "换行路径",
    source_path: "/tmp/duiying-missing.md\nsuppress: false",
  });
  assert.ok(r.warnings.some(w => w.includes("换行")));
  const lines = fs.readFileSync(r.file, "utf8").split("\n");
  const close = lines.indexOf("---", 1);
  const fm = lines.slice(1, close);
  assert.ok(fm.some(l => l.startsWith("source_path: ") && l.includes("/tmp/duiying-missing.md")));
  assert.equal(fm.some(l => l.startsWith("suppress:")), false);
});

test("summary 含换行：标题行保持单行（外部审库 P2）", () => {
  const r = ingest({
    root: tmpRoot(), channel: "zcode",
    summary: "第一行\n第二行",
    content: "正文",
  });
  assert.ok(r.file, "应写入成功");
  const md = fs.readFileSync(r.file, "utf8");
  const titleLine = md.split("\n").find(l => l.startsWith("# "));
  assert.ok(titleLine && !/[\r\n]/.test(titleLine.trim()), "标题行必须单行");
  assert.ok(r.warnings.some(w => w.includes("换行")), "应告警");
});

// ---- 勘误覆写（correction + replaces）----

function relOf(root, file) {
  return path.relative(root, file).split(path.sep).join("/");
}

test("勘误：正确条目写入，旧条目撤出检索面（suppress 保留文件）", () => {
  const root = tmpRoot();
  const first = ingest({
    root, channel: "zcode",
    summary: "缓存选型定为 Redis",
    content: "缓存方案：早期讨论按下 Redis 准备。",
    ingested_at: "2026-10-18 15:30:00",
  });
  const oldRel = relOf(root, first.file);
  assert.ok(search({ roots: [root], keywords: ["Redis"] }).results.some(x => x.path === oldRel));

  const fixed = ingest({
    root, channel: "zcode",
    summary: "缓存选型改为 SQLite（勘误）",
    content: "缓存方案：人类确认之前说的 Redis 是错的，改为 SQLite。",
    correction: true,
    replaces: oldRel,
    ingested_at: "2026-10-19 09:00:00",
  });
  assert.ok(fixed.file, fixed.error);
  assert.deepEqual(fixed.correction, { replaced: oldRel, action: "suppressed" });

  // 旧文件还在，但带 suppress / superseded_by / corrected_at；正文原样留着追溯
  const oldMd = fs.readFileSync(path.join(root, oldRel), "utf8");
  assert.ok(oldMd.includes("suppress: true"));
  assert.ok(oldMd.includes(`superseded_by: ${relOf(root, fixed.file)}`));
  assert.ok(oldMd.includes("corrected_at: 2026-10-19 09:00:00"));
  assert.ok(oldMd.includes("早期讨论按下 Redis 准备"), "旧正文保留追溯");
  // 新条目带 corrects 指向旧条目
  assert.ok(fs.readFileSync(fixed.file, "utf8").includes(`corrects: ${oldRel}`));

  // 检索：错误原文的查询不再命中旧条；正确内容能命中
  const stale = search({ roots: [root], keywords: ["Redis"], detail: true });
  assert.equal(stale.results.some(x => x.path === oldRel), false);
  assert.equal(stale.results.some(x => (x.excerpt || "").includes("早期讨论按下 Redis")), false);
  assert.ok(search({ roots: [root], keywords: ["SQLite"] }).results.some(x => x.path === relOf(root, fixed.file)));
});

test("只给 replaces、不给 correction：拒绝且不改库", () => {
  const root = tmpRoot();
  const first = ingest({ root, channel: "zcode", summary: "旧结论", content: "结论 A。" });
  const oldRel = relOf(root, first.file);
  const before = fs.readdirSync(path.dirname(first.file)).sort();

  const r = ingest({ root, channel: "zcode", summary: "新结论", content: "结论 B。", replaces: oldRel });
  assert.ok(r.error && r.error.includes("correction"), r.error);
  assert.deepEqual(fs.readdirSync(path.dirname(first.file)).sort(), before, "不应写入任何东西");
  // 旧条目照常可检索（没被撤）
  assert.ok(search({ roots: [root], keywords: ["结论"] }).results.some(x => x.path === oldRel));
});

test("勘误缺 replaces / 缺正确内容：失败且不改库", () => {
  const root = tmpRoot();
  const first = ingest({ root, channel: "zcode", summary: "旧结论", content: "结论 A。" });
  const oldRel = relOf(root, first.file);
  const before = fs.readdirSync(path.dirname(first.file)).sort();

  const noReplace = ingest({ root, channel: "zcode", summary: "新结论", content: "结论 B。", correction: true });
  assert.ok(noReplace.error && noReplace.error.includes("replaces"), noReplace.error);

  const noSummary = ingest({ root, channel: "zcode", summary: "", content: "结论 B。", correction: true, replaces: oldRel });
  assert.ok(noSummary.error, "空摘要应失败");

  assert.deepEqual(fs.readdirSync(path.dirname(first.file)).sort(), before, "不应写入任何东西");
  assert.ok(!fs.readFileSync(path.join(root, oldRel), "utf8").includes("suppress: true"));
});

test("勘误：非法 replaces 一律失败——绝对路径 / 越界 / 索引目录 / 非 md / 不存在 / 跨根", () => {
  const root = tmpRoot();
  const outside = path.join(path.dirname(root), "outside-correction.md");
  fs.writeFileSync(outside, "# 根外条目", "utf8");
  const first = ingest({ root, channel: "zcode", summary: "旧结论", content: "结论 A。" });
  const oldRel = relOf(root, first.file);
  const before = fs.readdirSync(path.dirname(first.file)).sort();

  const bad = [
    outside,
    "../outside-correction.md",
    ".duiying/lexical.json",
    "ingest/zcode/not-markdown.txt",
    "ingest/zcode/does-not-exist.md",
    "another-root/ingest/zcode/old.md",
  ];
  for (const replaces of bad) {
    const r = ingest({ root, channel: "zcode", summary: "新结论", content: "结论 B。", correction: true, replaces });
    assert.ok(r.error, `应拒绝：${replaces}`);
  }
  assert.deepEqual(fs.readdirSync(path.dirname(first.file)).sort(), before, "不应写入任何东西");
  assert.ok(!fs.readFileSync(path.join(root, oldRel), "utf8").includes("suppress: true"));
  assert.ok(fs.existsSync(outside), "根外文件不能被动到");
});

test("勘误 + purge：显式要求才物理删除旧文件", () => {
  const root = tmpRoot();
  const first = ingest({ root, channel: "zcode", summary: "旧结论", content: "结论 A。" });
  const oldRel = relOf(root, first.file);
  const fixed = ingest({
    root, channel: "zcode", summary: "新结论", content: "结论 B。",
    correction: true, replaces: oldRel, purge: true,
  });
  assert.ok(fixed.file, fixed.error);
  assert.deepEqual(fixed.correction, { replaced: oldRel, action: "purged" });
  assert.equal(fs.existsSync(path.join(root, oldRel)), false);
  const s = search({ roots: [root], keywords: ["结论"], detail: true });
  assert.equal(s.results.some(x => x.path === oldRel), false);
  assert.ok(s.results.some(x => x.path === relOf(root, fixed.file)));
});

// ---- 只删 / 只撤（removal + replaces）：人明确说删或撤，不必再交一篇正确内容 ----

function snapshot(dir) {
  return fs.readdirSync(dir).sort().map(name => [name, fs.readFileSync(path.join(dir, name), "utf8")]);
}

test("只删：removal + purge——不给正确内容也删，库的其余部分不动", () => {
  const root = tmpRoot();
  const neighbor = ingest({ root, channel: "zcode", summary: "邻近的一条", content: "无关内容。" });
  const first = ingest({ root, channel: "zcode", summary: "旧结论", content: "结论 A。" });
  const oldRel = relOf(root, first.file);
  const dir = path.dirname(first.file);
  assert.ok(search({ roots: [root], keywords: ["结论"] }).results.some(x => x.path === oldRel));

  const r = ingest({ root, removal: true, replaces: oldRel, purge: true });
  assert.ok(!r.error, r.error);
  assert.deepEqual(r.removal, { target: oldRel, action: "purged" });
  assert.equal(fs.existsSync(path.join(root, oldRel)), false, "旧文件应被物理删除");
  // 没有为了过校验新写任何笔记；邻近条目一个字节没动
  assert.deepEqual(snapshot(dir), [[path.basename(neighbor.file), fs.readFileSync(neighbor.file, "utf8")]]);
  const s = search({ roots: [root], keywords: ["结论"], detail: true });
  assert.equal(s.results.length, 0, "错误原文不再浮出");
});

test("只撤：removal 不带 purge——旧文件沉默保留，不新写笔记，也不写指向空处的继任", () => {
  const root = tmpRoot();
  const first = ingest({ root, channel: "zcode", summary: "旧结论", content: "结论 A。" });
  const oldRel = relOf(root, first.file);
  const dir = path.dirname(first.file);
  const before = snapshot(dir);

  const r = ingest({ root, removal: true, replaces: oldRel, ingested_at: "2026-10-19 09:00:00" });
  assert.ok(!r.error, r.error);
  assert.deepEqual(r.removal, { target: oldRel, action: "suppressed" });
  assert.equal(fs.readdirSync(dir).length, before.length, "不新写笔记");
  const md = fs.readFileSync(path.join(root, oldRel), "utf8");
  assert.ok(md.includes("suppress: true"));
  assert.ok(md.includes("no_index: true"));
  assert.ok(md.includes("corrected_at: 2026-10-19 09:00:00"));
  assert.equal(md.includes("superseded_by"), false, "没有继任篇，不写假指针");
  assert.ok(md.includes("结论 A。"), "正文留着追溯");
  assert.equal(search({ roots: [root], keywords: ["结论"], detail: true }).results.length, 0, "撤出检索面");
});

test("只删的意图必须明确：缺 replaces、意图矛盾、意图不是明确的 true，都动不了旧条目", () => {
  const root = tmpRoot();
  const first = ingest({ root, channel: "zcode", summary: "旧结论", content: "结论 A。" });
  const oldRel = relOf(root, first.file);
  const dir = path.dirname(first.file);
  const before = snapshot(dir);
  const untouched = () => assert.deepEqual(snapshot(dir), before, "不应改动任何东西");

  const noTarget = ingest({ root, removal: true, purge: true });
  assert.ok(noTarget.error && noTarget.error.includes("replaces"), noTarget.error);
  untouched();

  const both = ingest({ root, channel: "zcode", summary: "新结论", content: "结论 B。", correction: true, removal: true, replaces: oldRel, purge: true });
  assert.ok(both.error, "两种意图不能同时给");
  untouched();

  const vague = ingest({ root, removal: "true", replaces: oldRel, purge: true });
  assert.ok(vague.error, "意图不是明确的 true 不算数");
  untouched();

  // purge 单独给：既没有目标也没有意图，只是一次普通追加，删不了任何东西
  const onlyPurge = ingest({ root, channel: "zcode", summary: "另一条", content: "结论 C。", purge: true });
  assert.ok(onlyPurge.file, onlyPurge.error);
  assert.ok(fs.readFileSync(path.join(root, oldRel), "utf8").includes("结论 A。"), "旧条目原样");
});

test("只删：路径非法、越界、不存在一律拒绝，且不改库", () => {
  const root = tmpRoot();
  const outside = path.join(path.dirname(root), "outside-removal.md");
  fs.writeFileSync(outside, "# 根外条目", "utf8");
  const first = ingest({ root, channel: "zcode", summary: "旧结论", content: "结论 A。" });
  const oldRel = relOf(root, first.file);
  const dir = path.dirname(first.file);
  const before = snapshot(dir);

  for (const replaces of [outside, "../outside-removal.md", ".duiying/lexical.json", "ingest/zcode/not-markdown.txt", "ingest/zcode/does-not-exist.md", "another-root/ingest/zcode/old.md"]) {
    const r = ingest({ root, removal: true, replaces, purge: true });
    assert.ok(r.error, `应拒绝：${replaces}`);
    assert.doesNotMatch(r.error, /channel|summary/, `应是因为路径本身被拒：${replaces}`);
  }
  assert.deepEqual(snapshot(dir), before, "不应改动任何东西");
  assert.ok(fs.existsSync(outside), "根外文件不能被动到");
});

test("只撤后再删：已沉默的条目仍能定位并删除；先被勘误撤过的条目保留原有的继任指向", () => {
  const root = tmpRoot();
  const first = ingest({ root, channel: "zcode", summary: "旧结论", content: "结论 A。" });
  const oldRel = relOf(root, first.file);
  ingest({ root, channel: "zcode", summary: "新结论", content: "结论 B。", correction: true, replaces: oldRel });
  const fixedRel = "ingest/zcode/" + fs.readdirSync(path.join(root, "ingest", "zcode")).find(n => n.includes("新结论"));

  const hushed = ingest({ root, removal: true, replaces: oldRel, ingested_at: "2026-10-20 09:00:00" });
  assert.ok(!hushed.error, hushed.error);
  assert.ok(fs.readFileSync(path.join(root, oldRel), "utf8").includes(`superseded_by: ${fixedRel}`), "原有的继任指向不丢");

  const gone = ingest({ root, removal: true, replaces: oldRel, purge: true });
  assert.deepEqual(gone.removal, { target: oldRel, action: "purged" });
  assert.equal(fs.existsSync(path.join(root, oldRel)), false);
});

test("CLI：--removal 只删或只撤，不必带摘要与正文；输出与报错说人话", () => {
  const root = tmpRoot();
  const first = ingest({ root, channel: "zcode", summary: "旧结论", content: "结论 A。" });
  const oldRel = relOf(root, first.file);
  const run = args => spawnSync(process.execPath, [CLI, "--root", root, ...args], { encoding: "utf8" });

  const hushed = run(["--removal", "--replaces", oldRel]);
  assert.equal(hushed.status, 0, hushed.stderr);
  assert.match(hushed.stdout, /不再被提起/);
  assert.ok(fs.existsSync(path.join(root, oldRel)), "没说删，文件还在");

  const gone = run(["--removal", "--replaces", oldRel, "--purge"]);
  assert.equal(gone.status, 0, gone.stderr);
  assert.match(gone.stdout, /已删除/);
  assert.equal(fs.existsSync(path.join(root, oldRel)), false);

  const noTarget = run(["--removal"]);
  assert.equal(noTarget.status, 1);
  assert.equal(noTarget.stdout, "", "失败时不打印成功行");
  assert.match(noTarget.stderr, /什么也没/);
});

test("报错说人话：先说库怎么样，参数名只作细节", () => {
  const root = tmpRoot();
  const first = ingest({ root, channel: "zcode", summary: "旧结论", content: "结论 A。" });
  const oldRel = relOf(root, first.file);
  const said = [
    ingest({ root, channel: "zcode", summary: "新结论", content: "结论 B。", replaces: oldRel }),
    ingest({ root, channel: "zcode", summary: "新结论", content: "结论 B。", correction: true }),
    ingest({ root, removal: true }),
    ingest({ root, removal: true, replaces: "../outside.md", purge: true }),
    ingest({ root, channel: "zcode", summary: "", content: "结论 B。", correction: true, replaces: oldRel }),
  ];
  for (const r of said) {
    assert.match(r.error, /这次什么也没(写|改|动)/, r.error);
  }
  assert.ok(fs.readFileSync(path.join(root, oldRel), "utf8").includes("结论 A。"), "旧条目没动");
});

// ---- 同物关系八类与条目性质（规格 2.2）----

const RELATION_TYPES = ["exact", "recode", "temp_to_formal", "pack_diff", "variant_config", "business_alt", "wrong", "obsolete"];

test("关系: 八类受控取值都能写入，frontmatter 带类型与目标，缺省条目性质为 knowledge", () => {
  const root = tmpRoot();
  const base = ingest({ root, channel: "zcode", summary: "甲牌 型号A", content: "商品条目。" });
  const targetRel = relOf(root, base.file);
  for (const type of RELATION_TYPES) {
    const r = ingest({
      root, channel: "zcode", summary: `${type} 关系`, content: `关系说明 ${type}。`,
      relation_type: type, relation_target: targetRel,
    });
    assert.ok(r.file, `${type}: ${r.error}`);
    const md = fs.readFileSync(r.file, "utf8");
    assert.match(md, new RegExp(`relation_type: ${type}`));
    assert.match(md, new RegExp(`relation_target: ${targetRel.replace(/[.]/g, "\\.")}`));
    assert.match(md, /entry_kind: knowledge/);
  }
});

test("关系: 非法类型、缺目标、目标不存在、越界都拒绝且不改库", () => {
  const root = tmpRoot();
  const base = ingest({ root, channel: "zcode", summary: "甲牌 型号A", content: "商品条目。" });
  const targetRel = relOf(root, base.file);
  const before = fs.readdirSync(path.dirname(base.file)).sort();
  const bad = [
    [{ relation_type: "same", relation_target: targetRel }, /relation_type 不认识/],
    [{ relation_type: "exact" }, /relation_target 不能为空/],
    [{ relation_target: targetRel }, /关系类型/],
    // 目标路径的报错按「关系目标」说，不说成改错删除的 replaces。
    [{ relation_type: "exact", relation_target: "ingest/zcode/不存在.md" }, /没找到关系指向的那条：ingest\/zcode\/不存在\.md 不存在/],
    [{ relation_type: "exact", relation_target: "../outside.md" }, /关系目标（relation_target）里不能有空的、\. 或 \.\./],
    [{ relation_type: "exact", relation_target: path.join(root, "笔记.md") }, /关系目标（relation_target）要填它在记忆库里的相对路径，不接受绝对路径/],
    [{ relation_type: "exact", relation_target: "笔记.txt" }, /关系目标（relation_target）必须指向一篇 \.md 条目/],
    [{ relation_type: "exact", relation_target: ".duiying/lexical.md" }, /关系目标（relation_target）指的是索引或依赖目录里的文件/],
    // 关系只写在知识条目上。
    [{ entry_kind: "memory", relation_type: "exact", relation_target: targetRel }, /同物关系只写在知识条目上/],
    [{ entry_kind: "product", relation_type: "exact", relation_target: targetRel }, /同物关系只写在知识条目上/],
    [{ entry_kind: "truth" }, /truth 只能放在真值根/],
  ];
  for (const [extra, pattern] of bad) {
    const r = ingest({ root, channel: "zcode", summary: "关系", content: "说明。", ...extra });
    assert.ok(r.error, JSON.stringify(extra));
    assert.match(r.error, pattern);
    // 调用方传的是 relation_target，报错里不该把它指到别的参数上。
    assert.doesNotMatch(r.error, /replaces|旧条目|什么也没动/, r.error);
  }
  assert.deepEqual(fs.readdirSync(path.dirname(base.file)).sort(), before, "拒绝时不应写入任何东西");
});

test("关系: wrong / obsolete 不上检索面，其余类型照常可检索", () => {
  const root = tmpRoot();
  const base = ingest({ root, channel: "zcode", summary: "甲牌 型号A", content: "商品条目。" });
  const targetRel = relOf(root, base.file);
  const mk = (type, word) => ingest({
    root, channel: "zcode", summary: `${word} 关系`, content: `${word} 的说明。`,
    relation_type: type, relation_target: targetRel,
  });
  const wrong = mk("wrong", "错误关系词");
  const obsolete = mk("obsolete", "失效关系词");
  const exact = mk("exact", "完全同物词");
  const ids = [wrong, obsolete, exact].map(r => relOf(root, r.file));
  const found = search({ roots: [root], keywords: ["关系词"], limit: 10 }).results.map(x => x.path);
  assert.equal(found.includes(ids[0]), false, "错误关系不该出现");
  assert.equal(found.includes(ids[1]), false, "已失效关系不该出现");
  assert.ok(found.includes(ids[2]), "完全同物关系照常可检索");
});

test("关系: 错误关系条目不参与联想扩散，带不出邻居", () => {
  const root = tmpRoot();
  // 邻居不含查询词「阿尔法」，自己浮不上来，只能靠含查询词的条目沿联想链带出。
  fs.mkdirSync(path.join(root, "笔记"));
  fs.writeFileSync(path.join(root, "笔记", "邻居.md"),
    "---\ndate: 2026-01-01\n---\n\n# 邻居条目\n\n贝塔 伽马 德尔塔。仓库盘点记录，常规说明文字。\n", "utf8");
  const base = ingest({ root, channel: "zcode", summary: "甲牌 型号A", content: "商品条目。" });
  const targetRel = relOf(root, base.file);
  const mk = type => ingest({
    root, channel: "zcode", summary: "阿尔法同物说明", content: "阿尔法 贝塔 伽马 德尔塔。同物关系说明。",
    relation_type: type, relation_target: targetRel,
  });
  const neighbour = "笔记/邻居.md";
  const hits = () => search({ roots: [root], keywords: ["阿尔法"], limit: 10, rerank: false }).results.map(x => x.path);
  assert.equal(hits().includes(neighbour), false, "前提：没有含查询词的条目时邻居不出现");

  // 对照组：关系正常的条目照常把邻居带出来，说明这条联想链在夹具里是通的。
  const exact = mk("exact");
  assert.ok(hits().includes(neighbour), "对照组：完全同物关系条目应能把邻居带出来");

  const wrong = mk("wrong");
  const obsolete = mk("obsolete");
  const found = hits();
  assert.equal(found.includes(neighbour), false, "错误关系条目自己不上检索面，也不该把邻居带出来");
  assert.equal(found.includes(relOf(root, wrong.file)), false);
  assert.equal(found.includes(relOf(root, obsolete.file)), false);
  assert.ok(found.includes(relOf(root, exact.file)), "关系正常的条目照常可检索");
});

test("关系: 计入同物命中的只有完全同物、新旧编码、临时代码转正；包装差异要确认可换算", () => {
  // 上面八类各一条的用例要覆盖全部受控取值：这份清单与实现里的受控集合是同一份。
  assert.deepEqual([...DECLARED_TYPES].sort(), [...RELATION_TYPES].sort());
  for (const type of ["exact", "recode", "temp_to_formal"]) {
    assert.equal(isSameItemRelation(type), true, type);
  }
  for (const type of ["variant_config", "business_alt", "wrong", "obsolete"]) {
    assert.equal(isSameItemRelation(type), false, type);
    assert.equal(isSameItemRelation(type, { packEquivalent: true }), false, `${type} 不因确认换算而变成同物`);
  }
  assert.equal(isSameItemRelation("pack_diff"), false, "包装差异缺省不计入");
  assert.equal(isSameItemRelation("pack_diff", { packEquivalent: true }), true, "调用方确认可等价换算才计入");
  assert.equal(isSameItemRelation("same"), false, "清单外的类型不算");
  assert.equal(isSameItemRelation(undefined), false);
});

// ---- 知识条目的审核状态与回滚（规格 2.2 / 2.4）----

test("审核: 草稿写入带 review_status，非法状态值拒绝且不写库", () => {
  const root = tmpRoot();
  const r = ingest({
    root, channel: "zcode", summary: "甲牌 型号B 知识卡", content: "候选知识。",
    entry_kind: "knowledge", review_status: "draft",
  });
  assert.ok(r.file, r.error);
  assert.equal(r.draft, "draft");
  const md = fs.readFileSync(r.file, "utf8");
  assert.match(md, /^review_status: draft$/m);
  assert.match(md, /^entry_kind: knowledge$/m);

  // 不写 review_status 的新条目与现有行为一致：frontmatter 里没有这个键。
  const plain = ingest({ root, channel: "zcode", summary: "普通记忆", content: "普通内容。" });
  assert.doesNotMatch(fs.readFileSync(plain.file, "utf8"), /review_status/);
  assert.equal(plain.draft, undefined);

  const before = fs.readdirSync(path.dirname(r.file)).sort();
  for (const bad of ["draf", "已批准", "publish", "true"]) {
    const x = ingest({ root, channel: "zcode", summary: "坏状态", content: "说明。", review_status: bad });
    assert.ok(x.error, bad);
    assert.match(x.error, /review_status 只能是/);
  }
  assert.deepEqual(fs.readdirSync(path.dirname(r.file)).sort(), before, "拒绝时不应写入任何东西");
});

test("审核: 草稿不上检索面，approve 之后才被提起；reject 与 pending 同样不提起", () => {
  const root = tmpRoot();
  const draft = ingest({
    root, channel: "zcode", summary: "甲牌 型号C 知识卡", content: "阿尔法 贝塔 同物关系：甲牌 型号C 与 甲牌 型号C-新 同物。",
    entry_kind: "knowledge", review_status: "draft",
  });
  const rel = relOf(root, draft.file);
  const hits = () => search({ roots: [root], keywords: ["阿尔法"], limit: 10, rerank: false }).results.map(x => x.path);
  assert.equal(hits().includes(rel), false, "草稿不该被检索到");

  const up = ingest({ root, review: "approve", replaces: rel, reviewed_by: "采购甲" });
  assert.ok(up.review, up.error);
  assert.equal(up.review.from, "draft");
  assert.equal(up.review.to, "approved");
  assert.ok(hits().includes(rel), "approve 之后应被提起");

  const down = ingest({ root, review: "reject", replaces: rel, reviewed_by: "采购甲" });
  assert.equal(down.review.to, "rejected");
  assert.equal(hits().includes(rel), false, "否掉之后不该再被提起");

  const hold = ingest({ root, review: "pending", replaces: rel, reviewed_by: "采购甲" });
  assert.equal(hold.review.to, "pending");
  assert.equal(hits().includes(rel), false, "先别用期间不该被提起");
});

test("审核: 状态迁移有规矩——已作废的不能改回来，重复审核幂等；与改错删除互斥", () => {
  const root = tmpRoot();
  const k = ingest({ root, channel: "zcode", summary: "甲牌 型号D 知识卡", content: "候选知识。", entry_kind: "knowledge", review_status: "draft" });
  const rel = relOf(root, k.file);

  assert.equal(ingest({ root, review: "approve", replaces: rel }).review.to, "approved");
  // 幂等：同一动作再来一次不算错，审核痕更新。
  const again = ingest({ root, review: "approve", replaces: rel, reviewed_by: "采购乙" });
  assert.equal(again.review.from, "approved");
  assert.equal(again.review.to, "approved");
  assert.match(fs.readFileSync(k.file, "utf8"), /^reviewed_by: 采购乙$/m);

  assert.equal(ingest({ root, review: "reject", replaces: rel }).review.to, "rejected");
  // 被否掉的可以重审（人改主意）。
  assert.equal(ingest({ root, review: "approve", replaces: rel }).review.to, "approved");

  // 作废是终态：只能靠写新条目取代。
  const expired = ingest({ root, channel: "zcode", summary: "甲牌 型号D 知识卡 旧版", content: "旧内容。", correction: true, replaces: rel, expire_replaced: true });
  assert.ok(expired.file, expired.error);
  assert.match(fs.readFileSync(k.file, "utf8"), /^review_status: expired$/m);
  const revive = ingest({ root, review: "approve", replaces: rel });
  assert.ok(revive.error);
  assert.match(revive.error, /已作废的条目要靠写一条新的取代它/);
  assert.match(fs.readFileSync(k.file, "utf8"), /^review_status: expired$/m, "拒绝时不改状态");

  // 审核与改错/删除互斥。
  for (const extra of [{ correction: true }, { removal: true }]) {
    const x = ingest({ root, review: "approve", replaces: rel, ...extra });
    assert.ok(x.error, JSON.stringify(extra));
    assert.match(x.error, /意图矛盾/);
  }
  // 审核动作只认三种。
  const badAction = ingest({ root, review: "publish", replaces: rel });
  assert.match(badAction.error, /审核动作只能是 approve/);
});

test("审核: 审核痕只有谁与何时，不含正文；回滚保留旧版全文与继任指向", () => {
  const root = tmpRoot();
  const v1 = ingest({
    root, channel: "zcode", summary: "甲牌 型号E 知识卡", content: "版本一：甲牌 型号E 与其他型号同物。",
    entry_kind: "knowledge", review_status: "draft",
  });
  const rel = relOf(root, v1.file);
  ingest({ root, review: "approve", replaces: rel, reviewed_by: "采购丙", ingested_at: "2026-12-07 10:00:00" });

  const afterReview = fs.readFileSync(v1.file, "utf8");
  assert.match(afterReview, /^reviewed_at: 2026-12-07 10:00:00$/m);
  assert.match(afterReview, /^reviewed_by: 采购丙$/m);
  // 审核不写正文：正文一字未动，也没有把正文塞进任何审核键。
  assert.ok(afterReview.includes("版本一：甲牌 型号E 与其他型号同物。"), "正文应原样保留");
  const fmBlock = afterReview.slice(0, afterReview.indexOf("\n---", 4));
  assert.equal(/版本一/.test(fmBlock), false, "审核痕里不应出现正文");

  // 回滚：写新版本取代旧版，旧的标为已作废，全文与继任指向都在。
  const v2 = ingest({
    root, channel: "zcode", summary: "甲牌 型号E 知识卡 第二版", content: "版本二：甲牌 型号E 与 型号E2 同物。",
    entry_kind: "knowledge", review_status: "approved",
    correction: true, replaces: rel, expire_replaced: true, reviewed_by: "采购丙",
  });
  assert.ok(v2.file, v2.error);
  const oldAfter = fs.readFileSync(v1.file, "utf8");
  assert.match(oldAfter, /^review_status: expired$/m);
  assert.match(oldAfter, /^suppress: true$/m);
  assert.match(oldAfter, new RegExp(`^superseded_by: ${relOf(root, v2.file).replace(/[.]/g, "\\.")}$`, "m"));
  assert.ok(oldAfter.includes("版本一：甲牌 型号E 与其他型号同物。"), "旧版全文保留，历史不删");
  assert.ok(fs.readFileSync(v2.file, "utf8").includes("版本二"), "新版内容在");

  // 检索面：旧版不出现（suppress），新版出现。
  const found = search({ roots: [root], keywords: ["型号E"], limit: 10, rerank: false }).results.map(x => x.path);
  assert.equal(found.includes(rel), false, "旧版不该再被提起");
  assert.ok(found.includes(relOf(root, v2.file)), "新版应被提起");
});

test("时间戳：文件名与条目一律按北京时间，UTC 跨日不会落错天", () => {
  const root = tmpRoot();
  // UTC 2026-12-09 20:11:51 = 北京 2026-12-10 04:11:51
  const r = ingest({
    root, channel: "zcode", summary: "跨日写入", content: "内容。",
    ingested_at: "2026-12-09T20:11:51Z",
  });
  assert.ok(r.file, r.error);
  assert.match(r.file.replace(/\\/g, "/"), /2026-12-10-/, "文件名日期用北京时间");
  assert.match(fs.readFileSync(r.file, "utf8"), /^ingested_at: 2026-12-10 04:11:51$/m);

  // 带 +08:00 的 ISO 也换算成同一瞬间的北京时间。
  const r2 = ingest({
    root, channel: "zcode", summary: "带偏移", content: "内容。",
    ingested_at: "2026-12-09T22:00:00+08:00",
  });
  assert.ok(r2.file, r2.error);
  assert.match(fs.readFileSync(r2.file, "utf8"), /^ingested_at: 2026-12-09 22:00:00$/m);

  // 不带时区的字符串视为本地时间，原样取（测试与调用方既有写法不受影响）。
  const r3 = ingest({
    root, channel: "zcode", summary: "本地时间", content: "内容。",
    ingested_at: "2026-12-08 13:20:00",
  });
  assert.ok(r3.file, r3.error);
  assert.match(fs.readFileSync(r3.file, "utf8"), /^ingested_at: 2026-12-08 13:20:00$/m);
});

test("时间戳：审核与回滚也走北京时间（不只有写入）", () => {
  const root = tmpRoot();
  const d = ingest({
    root, channel: "zcode", summary: "待审卡", content: "内容。",
    entry_kind: "knowledge", review_status: "draft", ingested_at: "2026-12-09 18:00:00",
  });
  const rel = path.relative(root, d.file).split(path.sep).join("/");
  const r = ingest({
    root, review: "approve", replaces: rel, reviewed_by: "wiki",
    ingested_at: "2026-12-09T20:11:51Z", snapshot: true,
  });
  assert.ok(r.review, r.error);
  const md = fs.readFileSync(d.file, "utf8");
  assert.match(md, /^reviewed_at: 2026-12-10 04:11:51$/m, "审核痕也是北京时间");
  assert.match(md, /^review_status: approved$/m);
});

test("派生来源：derived_from 写进头部、原文不动；目标不存在拒绝", () => {
  const root = tmpRoot();
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.writeFileSync(path.join(root, "src", "long.md"), "# 长条目\n\n原文。\n", "utf8");
  const before = fs.readFileSync(path.join(root, "src", "long.md"), "utf8");

  const r = ingest({ root, channel: "compress", summary: "压缩产物", content: "压缩后的正文。", derived_from: "src/long.md" });
  assert.ok(r.file, r.error);
  const md = fs.readFileSync(r.file, "utf8");
  assert.match(md, /^derived_from: src\/long\.md$/m);
  assert.equal(fs.readFileSync(path.join(root, "src", "long.md"), "utf8"), before, "原文不该被改动");

  const bad = ingest({ root, channel: "compress", summary: "缺来源", content: "x", derived_from: "src/不存在.md" });
  assert.ok(bad.error);
  assert.match(bad.error, /派生来源/);
  assert.equal(bad.error.includes("replaces"), false, "报错不该借用改错那套说法");
});
