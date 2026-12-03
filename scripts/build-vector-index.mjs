#!/usr/bin/env node
/**
 * build-vector-index.mjs — 向量索引构建（安装手册第五章、docs/可选向量.md 配套）
 *
 * 扫描记忆根下全部 .md，用 embedding 后端出向量，写入 VectorStore。
 * 默认把索引放在 <根>/.duiying/vectors，供 MCP 按根读取。
 * --store 仍可指向别的目录（企业服务的 ENTERPRISE_VEC）。那种目录不会自动接到 MCP，
 * 除非只查一个根并且设置 DUIYING_VECTOR_STORE。
 *
 * 默认离线：不从网络拉模型。权重须已在 --model-path 或缓存目录。
 * 要允许运行时下载权重，必须显式加 --allow-remote。这不会上传笔记。
 *
 * 用法：
 *   node scripts/build-vector-index.mjs --root <记忆根> [--store <索引目录>] \
 *        [--model bge-small-zh] [--model-path <本地模型目录>] [--cache-dir <缓存>] \
 *        [--incremental] [--allow-remote] [--batch 8]
 */
import { createEmbedder, EMBEDDING_MODELS } from "../engine/embedding.mjs";
import { updateVectorIndex, vectorDir } from "../engine/vector-source.mjs";

const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : fallback;
};
const has = name => args.includes(`--${name}`);

const root = arg("root");
const modelKey = arg("model", "bge-small-zh");
if (!root) {
  console.log(`用法：node scripts/build-vector-index.mjs --root <记忆根目录> [--store <索引目录>] [--model ${modelKey}] [--model-path <目录>] [--cache-dir <目录>] [--incremental] [--allow-remote] [--batch 8]
未给 --store 时，索引写到该根的 .duiying/vectors。
默认离线。未安装可选依赖、或本地模型校验失败时退出，不改走远程。
内置模型：${Object.keys(EMBEDDING_MODELS).join(" / ")}（维度：${Object.values(EMBEDDING_MODELS).map(m => m.dim).join(" / ")}）`);
  process.exit(1);
}

const storeDir = arg("store") || vectorDir(root);
let embedder;
try {
  embedder = await createEmbedder({
    backend: "transformers.js",
    model: modelKey,
    offline: !has("allow-remote"),
    cacheDir: arg("cache-dir"),
    modelPath: arg("model-path"),
  });
} catch (err) {
  console.error(`[vec] ${err.message}`);
  process.exit(1);
}
if (!embedder) {
  console.error("[vec] embedding 后端不可用");
  process.exit(1);
}
console.log(`[vec] 模型 ${EMBEDDING_MODELS[modelKey].model}（${embedder.dim} 维）→ ${storeDir}`);

const report = await updateVectorIndex(root, {
  dir: storeDir,
  embedder,
  model: modelKey,
  create: true,
  rebuild: !has("incremental"),
  batch: Number(arg("batch", "8")),
  allowRemote: has("allow-remote"),
});
if (!report.ok) {
  console.error(`[vec] 未写入索引（${report.reason}${report.message ? `: ${report.message}` : ""}）`);
  process.exit(1);
}
console.log(`[vec] 完成：新增 ${report.added}，更新 ${report.updated}，未改 ${report.unchanged}，删除 ${report.removed}，失败 ${report.failed}，库内 ${report.docs} 条`);
if (report.failed) process.exit(2);
