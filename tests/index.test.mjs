import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { search } from "../engine/core.mjs";
import {
  INDEX_DIR_NAME, INDEX_FILE_NAME, refreshIndex, recallBackendAvailable, lastRecallMeta, indexPresent,
  vectorCandidateSource,
} from "../engine/candidate-recall.mjs";
import { duiyingExtensions } from "../mcp/extensions.mjs";
import { checkFrozenSet, loadFrozen } from "./frozen-eval.mjs";
import { ingest } from "../engine/ingest.mjs";
import { refreshIndexIfPresent } from "../engine/candidate-recall.mjs";
import { readVectorManifest, vectorDir, updateVectorIndex } from "../engine/vector-source.mjs";

const EXAMPLE = path.resolve("examples/partner-xiaolin");
const available = recallBackendAvailable();
// CI 的安装路径设置该变量：MiniSearch 用例必须实跑。未设置时，没装包就跳过。
const requireMini = process.env.DUIYING_REQUIRE_MINISEARCH === "1";
const skipWithoutMini = available || requireMini ? false : "minisearch 未安装";

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "duiying-index-"));
}
function write(dir, rel, body, mtime) {
  const p = path.join(dir, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, body);
  if (mtime) fs.utimesSync(p, mtime, mtime);
  return p;
}
function indexFile(root) {
  return path.join(root, INDEX_DIR_NAME, INDEX_FILE_NAME);
}

test("向量候选源预留且默认关闭", async () => {
  const source = vectorCandidateSource();
  assert.equal(typeof source.prepare, "function");
  assert.equal(typeof source.recall, "function");
  assert.equal(source.recall({}), null);
  assert.equal(await source.prepare({ roots: [EXAMPLE], queryText: "部署" }), null);
  assert.equal(duiyingExtensions.vectorCandidateSource, source);
  const ext = fs.readFileSync(new URL("../mcp/extensions.mjs", import.meta.url), "utf8");
  const recall = fs.readFileSync(new URL("../engine/candidate-recall.mjs", import.meta.url), "utf8");
  assert.equal(/onnx|transformers|bge-|@huggingface/i.test(ext + recall), false);
  const dir = tmp();
  const file = write(dir, "a.md", "# 甲\n\n部署方案写在这里。\n");
  // 刚写好的 mtime 可能比第一次 Date.now() 略晚。未来日期不加权（2.5），
  // 越过这一毫秒后近 30 天加权把同一词面分变成 3.1。钉死发生日和 now，
  // 两次检索的分数才可比。这里没有向量索引，结果必须全等，不能只比 path。
  const mtime = new Date("2026-05-01T00:00:00Z");
  fs.utimesSync(file, mtime, mtime);
  const nowMs = Date.parse("2026-06-01T00:00:00Z");
  const full = search({ roots: [dir], keywords: ["部署方案"], useLinks: false, index: false, nowMs });
  const plain = search({ roots: [dir], keywords: ["部署方案"], useLinks: false, nowMs });
  assert.deepEqual(plain.results, full.results);
});

test("排序层不引用 MiniSearch", () => {
  const core = fs.readFileSync(new URL("../engine/core.mjs", import.meta.url), "utf8");
  const lib = fs.readFileSync(new URL("../engine/lib.mjs", import.meta.url), "utf8");
  const surface = fs.readFileSync(new URL("../engine/surface.mjs", import.meta.url), "utf8");
  assert.equal(/minisearch/i.test(core), false);
  assert.equal(/minisearch/i.test(lib), false);
  assert.equal(surface.includes("recall-minisearch"), false);
  assert.equal(core.includes("candidate-recall"), true);
});

test("没有索引或索引损坏时，结果与强制全量扫描相同", () => {
  const dir = tmp();
  write(dir, "a.md", "# 甲\n\n部署方案写在这里。\n");
  write(dir, "b.md", "---\nsuppress: true\n---\n# 乙\n\n部署方案但整篇沉默。\n");
  const full = search({ roots: [dir], keywords: ["部署方案"], useLinks: false, index: false });
  const missing = search({ roots: [dir], keywords: ["部署方案"], useLinks: false });
  assert.deepEqual(missing.results.map(r => r.path), full.results.map(r => r.path));
  fs.mkdirSync(path.join(dir, INDEX_DIR_NAME), { recursive: true });
  fs.writeFileSync(indexFile(dir), "{ not json");
  const broken = search({ roots: [dir], keywords: ["部署方案"], useLinks: false });
  assert.deepEqual(broken.results.map(r => r.path), full.results.map(r => r.path));
  assert.equal(broken.results.some(r => r.path === "b.md"), false);
});

test("增量增删改、按根分片、冻结集与示例库不退步", { skip: skipWithoutMini }, () => {
  assert.equal(available, true, "DUIYING_REQUIRE_MINISEARCH=1 但 minisearch 未安装");
  const parent = tmp();
  const a = path.join(parent, "a");
  const b = path.join(parent, "b");
  fs.mkdirSync(a);
  fs.mkdirSync(b);
  write(a, "keep.md", "# 保留\n\n雾港班次只记在这一篇。\n");
  write(a, "edit.md", "# 旧稿\n\n这里原来写北岸旧词。\n");
  write(b, "other.md", "# 另一根\n\n雾港班次也出现，但属于另一个授权根。\n");
  const builtA = refreshIndex(a, { create: true });
  const builtB = refreshIndex(b, { create: true });
  assert.equal(builtA.ok, true);
  assert.equal(builtA.added, 2);
  assert.equal(builtB.added, 1);
  assert.equal(fs.existsSync(indexFile(a)), true);
  assert.equal(fs.existsSync(indexFile(b)), true);
  assert.equal(fs.existsSync(path.join(parent, INDEX_DIR_NAME)), false);

  const again = refreshIndex(a, { create: true });
  assert.equal(again.added, 0);
  assert.equal(again.updated, 0);
  assert.equal(again.removed, 0);
  assert.equal(again.unchanged, 2);

  write(a, "edit.md", "# 新稿\n\n改成北岸灯塔口令。\n");
  const edited = refreshIndex(a, { create: true });
  assert.equal(edited.updated, 1);
  assert.equal(edited.added, 0);
  assert.equal(edited.unchanged, 1);
  const otherUntouched = refreshIndex(b, { create: true });
  assert.equal(otherUntouched.unchanged, 1);
  assert.equal(otherUntouched.updated, 0);

  write(a, "fresh.md", "# 新增\n\n槲寄生口令只在新文件。\n");
  fs.rmSync(path.join(a, "keep.md"));
  const delta = refreshIndex(a, { create: true });
  assert.equal(delta.added, 1);
  assert.equal(delta.removed, 1);
  assert.equal(delta.unchanged, 1);

  const found = search({ roots: [a], keywords: ["北岸灯塔"], useLinks: false });
  assert.deepEqual(found.results.map(r => r.path), ["edit.md"]);
  const addedHit = search({ roots: [a], keywords: ["槲寄生"], useLinks: false });
  assert.deepEqual(addedHit.results.map(r => r.path), ["fresh.md"]);
  const gone = search({ roots: [a], keywords: ["雾港班次"], useLinks: false });
  assert.equal(gone.results.some(r => r.path === "keep.md"), false);
  const onlyB = search({ roots: [b], keywords: ["雾港班次"], useLinks: false });
  assert.deepEqual(onlyB.results.map(r => r.path), ["other.md"]);
  const meta = lastRecallMeta();
  assert.equal(meta.shardDocs, 1);
  assert.ok(meta.materialized <= 1);

  // 一个根没有索引时，不拿另一根的索引凑结果。
  const mixed = search({ roots: [a, b], keywords: ["槲寄生口令"], useLinks: false, index: false });
  fs.rmSync(indexFile(b));
  assert.equal(indexPresent(b), false);
  const fallback = search({ roots: [a, b], keywords: ["槲寄生口令"], useLinks: false });
  assert.deepEqual(fallback.results.map(r => r.path), mixed.results.map(r => r.path));

  const sup = tmp();
  write(sup, "show.md", "# 可见\n\n青岚浇灌写在苗圃。\n");
  write(sup, "hide.md", "---\nsuppress_when: [浇灌]\n---\n# 条件沉默\n\n青岚浇灌不要在这个词下浮出。\n");
  write(sup, "old.md", "---\nsuperseded_by: next.md\n---\n# 旧\n\n部署方案第一版。\n");
  write(sup, "next.md", "# 新\n\n部署方案第二版。\n");
  write(sup, "near.md", "# 近形\n\n网和路是分开记的。\n");
  refreshIndex(sup, { create: true });
  const hidden = search({ roots: [sup], keywords: ["青岚浇灌"], useLinks: false });
  assert.equal(hidden.results.some(r => r.path === "hide.md"), false);
  assert.ok(hidden.results.some(r => r.path === "show.md"));
  const replaced = search({ roots: [sup], keywords: ["部署方案"], useLinks: false });
  assert.match(replaced.results.find(r => r.path === "old.md").note, /next\.md/);
  const uni = search({ roots: [sup], keywords: ["网路"], useLinks: false });
  assert.equal(uni.results[0].path, "near.md");
  assert.equal(uni.results[0].note, "按单字近似匹配");

  const copied = tmp();
  fs.cpSync(EXAMPLE, copied, { recursive: true });
  assert.equal(refreshIndex(copied, { create: true }).ok, true);
  const deployFull = search({ roots: [copied], keywords: ["部署"], limit: 10, index: false });
  const deployIdx = search({ roots: [copied], keywords: ["部署"], limit: 10 });
  const deployPaths = deployIdx.results.map(r => r.path);
  assert.ok(deployPaths.indexOf("会议纪要.md") < deployPaths.indexOf("决策记录.md"));
  assert.ok(deployPaths.includes("协作偏好.md"));
  assert.ok(deployIdx.results.every(r => r.path !== "README.md" && !r.links.includes("README.md")));
  assert.match(deployIdx.results.find(r => r.path === "决策记录.md").note, /会议纪要\.md/);
  const sqlite = search({ roots: [copied], keywords: ["SQLite"], limit: 10 });
  const sqlitePaths = sqlite.results.map(r => r.path);
  assert.ok(sqlitePaths.indexOf("决策记录.md") < sqlitePaths.indexOf("会议纪要.md"));
  assert.equal(sqlite.results.find(r => r.path === "决策记录.md").note, undefined);
  const sql = search({ roots: [copied], keywords: ["手写 SQL"], limit: 10 });
  assert.equal(sql.results.find(r => r.path === "决策记录.md").note, undefined);
  const recentFull = search({ roots: [copied], keywords: ["最近"], queryText: "最近", limit: 10, index: false });
  const recentIdx = search({ roots: [copied], keywords: ["最近"], queryText: "最近", limit: 10 });
  assert.deepEqual(recentIdx.results.map(r => r.path), recentFull.results.map(r => r.path));
  assert.ok(deployFull.results.length >= 1);

  const frozenRoot = tmp();
  fs.cpSync(path.resolve("evals/frozen/2026-11-22"), path.join(frozenRoot, "frozen"), { recursive: true });
  const frozenDir = path.join(frozenRoot, "frozen");
  const { spec } = loadFrozen(frozenDir);
  const fixtures = path.join(frozenDir, "fixtures");
  for (const name of spec.roots ? ["qinglan", "lumen"] : ["qinglan", "lumen"]) {
    const report = refreshIndex(path.join(fixtures, name), { create: true });
    assert.equal(report.ok, true, name);
  }
  const failures = checkFrozenSet(fixtures, spec);
  assert.deepEqual(failures, [], failures.map(f => `${f.id}: ${f.errors.join("; ")}`).join("\n"));
});

test("虚构大库：索引查询不读完全部正文，并仍守住沉默", { skip: skipWithoutMini }, () => {
  assert.equal(available, true, "DUIYING_REQUIRE_MINISEARCH=1 但 minisearch 未安装");
  const dir = tmp();
  const n = 1200;
  for (let i = 0; i < n; i++) {
    const id = String(i).padStart(4, "0");
    write(dir, `雾港班次${id}.md`, `# 雾港班次${id}\n\n虚构班次 ${id}。码头灯语与潮汐表无关。\n`);
  }
  write(dir, "rare.md", "# 北岸灯塔\n\n只有这一篇写了北岸灯塔口令。\n");
  write(dir, "sealed.md", "---\nsuppress: true\n---\n# 封存\n\n北岸灯塔口令不该浮出。\n");
  const built = refreshIndex(dir, { create: true });
  assert.equal(built.docs, n + 2);

  const fullStarted = process.hrtime.bigint();
  const full = search({ roots: [dir], keywords: ["北岸灯塔口令"], useLinks: false, index: false });
  const fullMs = Number(process.hrtime.bigint() - fullStarted) / 1e6;

  const warm = refreshIndex(dir, { create: true });
  assert.equal(warm.unchanged, n + 2);
  assert.equal(warm.updated, 0);

  const idxStarted = process.hrtime.bigint();
  const indexed = search({ roots: [dir], keywords: ["北岸灯塔口令"], useLinks: false });
  const idxMs = Number(process.hrtime.bigint() - idxStarted) / 1e6;
  const meta = lastRecallMeta();

  assert.deepEqual(indexed.results.map(r => r.path), ["rare.md"]);
  assert.deepEqual(full.results.map(r => r.path), ["rare.md"]);
  assert.equal(indexed.results.some(r => r.path === "sealed.md"), false);
  assert.ok(meta.materialized < 10, `materialized ${meta.materialized}`);
  assert.ok(meta.shardDocs > 1000);
  console.log(`[index-bench] files=${n + 2} full_scan_ms=${fullMs.toFixed(1)} index_query_ms=${idxMs.toFixed(1)} materialized=${meta.materialized}`);
});

// ---- 勘误覆写与索引（同一次写入里旧条目从索引消失）----

function relOf(root, file) {
  return path.relative(root, file).split(path.sep).join("/");
}

test("勘误：词面索引里旧条目消失，只留正确条目", { skip: skipWithoutMini }, () => {
  const root = tmp();
  const first = ingest({ root, channel: "zcode", summary: "缓存选型定为 Redis", content: "早期按 Redis 准备。" });
  const oldRel = relOf(root, first.file);
  assert.equal(refreshIndex(root, { create: true }).ok, true);
  const before = JSON.parse(fs.readFileSync(indexFile(root), "utf8"));
  assert.ok(oldRel in before.docs, "建索引时旧条目应在");

  const fixed = ingest({
    root, channel: "zcode", summary: "缓存选型改为 SQLite（勘误）", content: "确认 Redis 是错的，改为 SQLite。",
    correction: true, replaces: oldRel,
  });
  assert.ok(fixed.file, fixed.error);
  assert.equal(refreshIndexIfPresent(root).ok, true);

  const after = JSON.parse(fs.readFileSync(indexFile(root), "utf8"));
  assert.equal(oldRel in after.docs, false, "旧条目应从索引消失");
  assert.ok(relOf(root, fixed.file) in after.docs, "正确条目应在索引里");
  const stale = search({ roots: [root], keywords: ["Redis"], detail: true });
  assert.equal(stale.results.some(r => r.path === oldRel), false);
});

test("勘误：向量索引里旧条目消失（假嵌入器，不依赖真模型）", async () => {
  const root = tmp();
  const first = ingest({ root, channel: "zcode", summary: "缓存选型定为 Redis", content: "早期按 Redis 准备。" });
  const oldRel = relOf(root, first.file);
  const fake = {
    dim: 4,
    embed: async texts => texts.map((t, i) => [1, (i % 3) / 10, 0, 0]),
    embedQuery: async () => [1, 0, 0, 0],
  };
  const built = await updateVectorIndex(root, { create: true, embedder: fake });
  assert.equal(built.ok, true, JSON.stringify(built));
  assert.ok(oldRel in readVectorManifest(vectorDir(root)).files, "建索引时旧条目应在");

  const fixed = ingest({
    root, channel: "zcode", summary: "缓存选型改为 SQLite（勘误）", content: "确认 Redis 是错的，改为 SQLite。",
    correction: true, replaces: oldRel,
  });
  assert.ok(fixed.file, fixed.error);
  const updated = await updateVectorIndex(root, { embedder: fake });
  assert.equal(updated.ok, true, JSON.stringify(updated));
  assert.equal(oldRel in readVectorManifest(vectorDir(root)).files, false, "旧条目应从向量索引消失");
  assert.ok(relOf(root, fixed.file) in readVectorManifest(vectorDir(root)).files);
});

test("只撤/只删：词面索引里旧条目消失，且不新添任何条目", { skip: skipWithoutMini }, () => {
  const root = tmp();
  const first = ingest({ root, channel: "zcode", summary: "缓存选型定为 Redis", content: "早期按 Redis 准备。" });
  const oldRel = relOf(root, first.file);
  assert.equal(refreshIndex(root, { create: true }).ok, true);
  assert.ok(oldRel in JSON.parse(fs.readFileSync(indexFile(root), "utf8")).docs, "建索引时旧条目应在");

  const hushed = ingest({ root, removal: true, replaces: oldRel });
  assert.ok(!hushed.error, hushed.error);
  assert.equal(refreshIndexIfPresent(root).ok, true);
  let docs = JSON.parse(fs.readFileSync(indexFile(root), "utf8")).docs;
  assert.equal(oldRel in docs, false, "只撤后旧条目应从索引消失");
  assert.deepEqual(Object.keys(docs), [], "只撤不新添条目");
  assert.equal(search({ roots: [root], keywords: ["Redis"], detail: true }).results.length, 0);

  // 已沉默的条目接着删：索引里本来就没有它，照常成功
  const gone = ingest({ root, removal: true, replaces: oldRel, purge: true });
  assert.deepEqual(gone.removal, { target: oldRel, action: "purged" });
  assert.equal(refreshIndexIfPresent(root).ok, true);
  docs = JSON.parse(fs.readFileSync(indexFile(root), "utf8")).docs;
  assert.deepEqual(Object.keys(docs), []);
});

test("知识草稿不进索引，审核通过后重建才进；转出 approved 又退出", { skip: skipWithoutMini }, () => {
  const root = tmp();
  const draft = ingest({
    root, channel: "zcode", summary: "甲牌 型号F 知识卡", content: "阿尔法 同物关系说明。",
    entry_kind: "knowledge", review_status: "draft",
  });
  const rel = relOf(root, draft.file);
  assert.equal(refreshIndex(root, { create: true }).ok, true);
  const built = JSON.parse(fs.readFileSync(indexFile(root), "utf8"));
  assert.equal(rel in built.docs, false, "草稿不该进索引：也不占候选名额");
  assert.equal(search({ roots: [root], keywords: ["阿尔法"], detail: true }).results.length, 0);

  // 审核通过：ingest 里的审核动作会顺手刷新已有索引。
  const up = ingest({ root, review: "approve", replaces: rel, reviewed_by: "采购丁" });
  assert.equal(up.review.to, "approved");
  assert.ok(rel in JSON.parse(fs.readFileSync(indexFile(root), "utf8")).docs, "通过后应进索引");
  assert.ok(search({ roots: [root], keywords: ["阿尔法"], detail: true }).results.some(r => r.path === rel));

  // 否掉：退出索引。
  ingest({ root, review: "reject", replaces: rel });
  assert.equal(rel in JSON.parse(fs.readFileSync(indexFile(root), "utf8")).docs, false);
  assert.equal(search({ roots: [root], keywords: ["阿尔法"], detail: true }).results.length, 0);
});
