/**
 * MCP 向量候选：可用时并入词面，不可用时与纯词面一致。
 * 不安装 @huggingface/transformers，也不下载模型。嵌入器用测试里的假实现。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { search } from "../engine/core.mjs";
import { buildStats } from "../engine/lib.mjs";
import { registerCandidateRecall } from "../engine/candidate-recall.mjs";
import { readMemoryWithinRoot } from "../engine/scan.mjs";
import {
  prepareVectorQuery,
  refreshVectorIfPresent,
  updateVectorIndex,
  vectorCandidateSource,
  vectorDir,
} from "../engine/vector-source.mjs";
import { DEFAULT_EMBEDDING_WEIGHT } from "../engine/embedding.mjs";
import { callTool } from "../mcp/server.mjs";

const SERVER = fileURLToPath(new URL("../mcp/server.mjs", import.meta.url));
const FETCH = fileURLToPath(new URL("../scripts/fetch-embedding-model.mjs", import.meta.url));
const DIRS = [];

function scratch() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "duiying-mcp-vec-"));
  DIRS.push(dir);
  return dir;
}
function write(dir, rel, body) {
  const file = path.join(dir, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
  return file;
}
test.after(() => {
  for (const dir of DIRS) fs.rmSync(dir, { recursive: true, force: true });
});

function fakeEmbedder() {
  const calls = [];
  const embedder = {
    dim: 4,
    async embed(texts) {
      calls.push(texts.length);
      return texts.map(text => {
        const raw = String(text);
        if (raw.includes("EMBED-FAIL")) throw new Error("embed failed");
        const v = new Float32Array(4);
        if (raw.includes("服务中断")) v[0] = 1;
        else if (raw.includes("部署方案")) v[1] = 1;
        else v[2] = 1;
        return v;
      });
    },
    async embedQuery(text) {
      const v = new Float32Array(4);
      const raw = String(text);
      if (raw.includes("宕机")) v[0] = 1;
      else if (raw.includes("部署")) v[1] = 1;
      else v[3] = 1;
      return v;
    },
  };
  return { embedder, calls };
}

function sourceWith(embedder) {
  return {
    prepare: request => prepareVectorQuery({ ...request, embedder }),
    recall: request => vectorCandidateSource.recall(request),
  };
}

test("默认安装不把向量运行时写成依赖，版本号不变", () => {
  const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(pkg.version, "0.5.0-enterprise-preview");
  const deps = { ...(pkg.dependencies || {}), ...(pkg.optionalDependencies || {}) };
  assert.equal(deps["@huggingface/transformers"], undefined);
  assert.equal(deps["onnxruntime-node"], undefined);
  assert.equal(deps["sqlite-vec"], undefined);
  assert.equal(deps.minisearch, "7.2.0");
});

test("向量不可用时 MCP 结果与词面一致", async () => {
  const dir = scratch();
  write(dir, "部署.md", "# 部署\n\n部署方案需要记住。\n");
  write(dir, "服务中断.md", "# 服务中断\n\n生产环境服务中断两小时。\n");
  const lexical = search({
    roots: [dir], keywords: ["主机宕机"], queryText: "主机宕机", useLinks: false, index: false,
  });
  const viaTool = await callTool("memory_surface", {
    query: "主机宕机", root: [dir], index: false,
  });
  assert.equal(viaTool.isError, undefined);
  assert.equal(lexical.results.some(item => item.path === "服务中断.md"), false);
  assert.match(viaTool.text, /没有命中的记忆/);
  assert.equal(await prepareVectorQuery({ roots: [dir], queryText: "主机宕机" }), null);

  const mcp = spawnSync(process.execPath, [SERVER], {
    input: `${JSON.stringify({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "memory_surface", arguments: { query: "部署方案", root: [dir], index: false } },
    })}\n`,
    encoding: "utf8",
  });
  assert.equal(mcp.status, 0, mcp.stderr);
  const message = JSON.parse(mcp.stdout.trim().split("\n").at(-1));
  assert.match(message.result.content[0].text, /部署\.md/);
  assert.doesNotMatch(message.result.content[0].text, /服务中断\.md/);
});

test("向量可用时 MCP 并入近邻且沉默不复活", async () => {
  const dir = scratch();
  write(dir, "服务中断.md", "# 服务中断\n\n生产环境服务中断两小时，根因是数据库连接池耗尽。\n");
  write(dir, "部署.md", "# 部署\n\n部署方案需要记住。服务部署用 Docker。\n");
  write(dir, "沉默.md", "---\nsuppress: true\n---\n# 沉默\n\n服务中断也写了但不要浮。\n");
  write(dir, "团建.md", "# 团建\n\n季度团建安排在月末。\n");
  const { embedder, calls } = fakeEmbedder();
  const built = await updateVectorIndex(dir, { embedder, create: true });
  assert.equal(built.ok, true);
  assert.equal(built.added, 4);
  assert.ok(fs.existsSync(path.join(vectorDir(dir), "manifest.json")));
  const before = calls.length;
  const again = await refreshVectorIfPresent(dir, { embedder });
  assert.equal(again.unchanged, 4);
  assert.equal(again.updated, 0);
  assert.equal(calls.length, before);

  const source = sourceWith(embedder);
  const semantic = await callTool("memory_surface", {
    query: "主机宕机", root: [dir], index: false,
  }, { vectorSource: source });
  assert.match(semantic.text, /服务中断\.md/);
  assert.doesNotMatch(semantic.text, /沉默\.md/);
  assert.doesNotMatch(semantic.text, /按单字近似匹配/);

  const fused = await callTool("memory_surface", {
    query: "部署方案", root: [dir], index: false,
  }, { vectorSource: source });
  const plain = search({
    roots: [dir], keywords: ["部署方案"], useLinks: false, index: false,
  });
  assert.match(fused.text, /部署\.md/);
  assert.ok(plain.results.some(item => item.path === "部署.md"));

  const off = await callTool("memory_surface", {
    query: "主机宕机", root: [dir], index: false, vector: false,
  }, { vectorSource: source });
  assert.match(off.text, /没有命中的记忆/);

  const forced = await prepareVectorQuery({
    roots: [dir], queryText: "主机宕机", embedder, env: { DUIYING_VECTOR: "0" },
  });
  assert.equal(forced, null);

  let recalls = 0;
  let live = true;
  const only = readMemoryWithinRoot(dir, "团建.md");
  registerCandidateRecall({
    available: () => live,
    present: () => true,
    recall: () => {
      recalls += 1;
      return { docs: [only], stats: buildStats([only]) };
    },
    refresh: () => ({ ok: false, reason: "unavailable" }),
  });
  try {
    const partial = search({
      roots: [dir],
      keywords: ["主机宕机"],
      queryText: "主机宕机",
      useLinks: false,
      vector: await source.prepare({ roots: [dir], queryText: "主机宕机" }),
    });
    assert.equal(recalls, 1);
    assert.ok(partial.results.some(item => item.path === "服务中断.md"));
    assert.equal(partial.results.some(item => item.path === "沉默.md"), false);
    const hit = partial.results.find(item => item.path === "服务中断.md");
    assert.equal(hit.match, "semantic");
  } finally {
    live = false;
  }
});

test("向量库按哈希增量更新，失败的文件不挡住其余，模型不一致则不写", async () => {
  const dir = scratch();
  write(dir, "甲.md", "# 甲\n\n部署方案在这一篇。\n");
  write(dir, "乙.md", "# 乙\n\n服务中断记在这里。\n");
  const { embedder, calls } = fakeEmbedder();
  const first = await updateVectorIndex(dir, { embedder, create: true });
  assert.equal(first.added, 2);
  write(dir, "甲.md", "# 甲\n\n部署方案改了一个句子。\n");
  const edited = await refreshVectorIfPresent(dir, { embedder });
  assert.equal(edited.updated, 1);
  assert.equal(edited.unchanged, 1);
  fs.rmSync(path.join(dir, "乙.md"));
  const removed = await refreshVectorIfPresent(dir, { embedder });
  assert.equal(removed.removed, 1);
  const { LocalFileStore } = await import("../engine/vector-store.mjs");
  const store = new LocalFileStore(vectorDir(dir), { dim: 4 }).load();
  assert.deepEqual(store.ids(), ["甲.md"]);

  write(dir, "坏.md", "# 坏\n\nEMBED-FAIL 这一篇嵌入失败。\n");
  const skipped = await refreshVectorIfPresent(dir, { embedder });
  assert.equal(skipped.ok, true);
  assert.equal(skipped.failed, 1);
  assert.ok(skipped.unchanged >= 1);
  assert.equal(new LocalFileStore(vectorDir(dir), { dim: 4 }).load().ids().includes("坏.md"), false);

  const ingested = await callTool("memory_ingest", {
    summary: "补一条服务中断之后的记录",
    channel: "test",
    content: "服务中断之后又写了一笔。",
    root: [dir],
  });
  assert.equal(ingested.isError, undefined);
  assert.match(ingested.text, /已入库/);
  const lexicalStill = search({
    roots: [dir], keywords: ["又写了一笔"], useLinks: false, index: false,
  });
  assert.ok(lexicalStill.results.length >= 1);

  const manifestPath = path.join(vectorDir(dir), "manifest.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  manifest.model = "other-model";
  fs.writeFileSync(manifestPath, JSON.stringify(manifest));
  const seen = calls.length;
  const mismatch = await refreshVectorIfPresent(dir, { embedder });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.reason, "model-mismatch");
  assert.equal(calls.length, seen);

  const absent = scratch();
  const none = await refreshVectorIfPresent(absent, { embedder });
  assert.equal(none.absent, true);
  assert.equal(fs.existsSync(vectorDir(absent)), false);
});

test("向量命中不串根，也不读出授权根", async () => {
  const parent = scratch();
  const a = path.join(parent, "a");
  const b = path.join(parent, "b");
  fs.mkdirSync(a);
  fs.mkdirSync(b);
  write(a, "note.md", "# 甲\n\n服务中断只在甲根。\n");
  write(b, "note.md", "# 乙\n\n服务中断只在乙根。\n");
  write(parent, "outside.md", "# 外面\n\n服务中断不在任何授权根。\n");
  const { embedder } = fakeEmbedder();
  assert.equal((await updateVectorIndex(a, { embedder, create: true })).ok, true);
  const { LocalFileStore } = await import("../engine/vector-store.mjs");
  const store = new LocalFileStore(vectorDir(a), { dim: 4 }).load();
  store.upsert([{ id: "../outside.md", vec: Float32Array.from([1, 0, 0, 0]) }]);
  store.flush();
  const vector = await prepareVectorQuery({
    roots: [a, b], queryText: "主机宕机", embedder,
  });
  assert.equal(vector.stores.length, 1);
  const result = search({
    roots: [a, b],
    keywords: ["主机宕机"],
    queryText: "主机宕机",
    useLinks: false,
    index: false,
    vector,
  });
  const hits = result.results.filter(item => item.path === "note.md");
  assert.equal(hits.length, 1);
  assert.equal(hits[0].root, a.split(path.sep).join("/"));
  assert.equal(result.results.some(item => item.path.includes("outside")), false);
});

test("获取模型的脚本不带 --download 时不访问网络", () => {
  const ran = spawnSync(process.execPath, [FETCH], { encoding: "utf8" });
  assert.equal(ran.status, 2, ran.stderr);
  assert.match(ran.stdout, /不会访问网络/);
  assert.match(ran.stdout, new RegExp(DEFAULT_EMBEDDING_WEIGHT.sha256));
});

test("说明写明可选向量与词面退回，且不把 PDF / WPS 写成已支持", () => {
  const doc = fs.readFileSync(new URL("../docs/可选向量.md", import.meta.url), "utf8");
  assert.ok(doc.includes(DEFAULT_EMBEDDING_WEIGHT.sha256));
  assert.ok(doc.includes(String(DEFAULT_EMBEDDING_WEIGHT.bytes)));
  assert.match(doc, /未安装/);
  assert.match(doc, /词面/);
  assert.match(doc, /不转换 Word、PDF 或 WPS|不转换 Word \/ PDF \/ WPS|PDF、WPS 仍不转换/);
  assert.doesNotMatch(doc, /向量总是开启|PDF 已支持|WPS 已支持/);
});
