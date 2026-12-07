/**
 * vector-source.mjs — MCP 用的可选向量候选源。
 *
 * 接到已有的 LocalFileStore 与 createEmbedder。默认后端仍是 none：
 * 没有该根的向量索引、没装可选依赖、本地权重校验失败或嵌入失败时，
 * prepare() 返回 null，调用方继续纯词面，不抛给用户。
 * 本模块加载时不 import 可选包；只有真要嵌入时才由 createEmbedder 动态导入。
 * 运行时默认离线。本地失败不会改走远程嵌入。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { BGE_QUERY_PREFIX, EMBEDDING_MODELS, createEmbedder } from "./embedding.mjs";
import { flagEnabled } from "./lib.mjs";
import {
  INDEX_DIR_NAME, SKIP_DIRS, readMemoryWithinRoot, resolvedRoot, walkMarkdown,
} from "./scan.mjs";
import { LocalFileStore } from "./vector-store.mjs";
import { isNoIndex, parseFrontmatter } from "./lib.mjs";

const FORMAT = 1;
const MANIFEST_NAME = "manifest.json";

let cachedEmbedder = null;
let cachedEmbedderKey = "";

export function vectorDir(root) {
  return path.join(path.resolve(root), INDEX_DIR_NAME, "vectors");
}

export function vectorIndexPresent(root, dir = vectorDir(root)) {
  try { return fs.existsSync(path.join(dir, "vectors.meta.json")); } catch { return false; }
}

function manifestFile(dir) {
  return path.join(dir, MANIFEST_NAME);
}

export function readVectorManifest(dir) {
  try {
    const raw = JSON.parse(fs.readFileSync(manifestFile(dir), "utf8"));
    if (!raw || raw.format !== FORMAT || !raw.files || typeof raw.files !== "object") return null;
    return raw;
  } catch {
    return null;
  }
}

function writeVectorManifest(dir, manifest) {
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${manifestFile(dir)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(manifest));
  fs.renameSync(tmp, manifestFile(dir));
}

/** 与构建脚本共用的文档侧文本。查询侧不加这段，由 embedQuery 加指令前缀。 */
export function vectorDocumentText(rel, text) {
  return `${rel}\n${text}`;
}

function relOf(rootFwd, file) {
  return path.resolve(file).split(path.sep).join("/").replace(`${rootFwd}/`, "");
}

function sha256(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

async function loadEmbedder(opts) {
  if (opts.embedder) return opts.embedder;
  const model = opts.model || "bge-small-zh";
  const modelPath = String(opts.modelPath || opts.env?.DUIYING_EMBED_MODEL || "").trim();
  const cacheDir = String(opts.cacheDir || opts.env?.DUIYING_EMBED_CACHE || "").trim();
  const key = `${model}\0${modelPath}\0${cacheDir}\0${opts.allowRemote === true}`;
  if (cachedEmbedder && cachedEmbedderKey === key) return cachedEmbedder;
  cachedEmbedderKey = key;
  try {
    cachedEmbedder = await createEmbedder({
      backend: "transformers.js",
      model,
      offline: opts.allowRemote !== true,
      cacheDir: cacheDir || undefined,
      modelPath: modelPath || undefined,
    });
    return cachedEmbedder;
  } catch (err) {
    cachedEmbedder = null;
    cachedEmbedderKey = "";
    throw err;
  }
}

function locateStores(roots, env) {
  const found = [];
  for (const root of roots) {
    if (!root) continue;
    const dir = vectorDir(root);
    if (vectorIndexPresent(root, dir)) found.push({ root, dir });
  }
  if (found.length) return found;
  const shared = String(env?.DUIYING_VECTOR_STORE || "").trim();
  if (roots.length === 1 && shared && vectorIndexPresent(roots[0], shared)) {
    return [{ root: roots[0], dir: path.resolve(shared) }];
  }
  return [];
}

function openStore(dir, embedder, modelKey) {
  const manifest = readVectorManifest(dir);
  if (manifest) {
    if (manifest.model !== modelKey) return null;
    if (manifest.dim !== embedder.dim) return null;
    if (manifest.queryPrefix !== BGE_QUERY_PREFIX) return null;
  }
  const store = new LocalFileStore(dir, { dim: embedder.dim });
  store.load();
  return store;
}

/**
 * 向量可用时返回 { queryVec, stores, k }，否则 null。
 * 不写索引，不因失败抛错。
 */
export async function prepareVectorQuery(request = {}) {
  const env = request.env || process.env;
  if (request.enabled === false) return null;
  if (!flagEnabled(env.DUIYING_VECTOR, true)) return null;
  const queryText = String(request.queryText ?? "").trim();
  if (!queryText) return null;
  const roots = Array.isArray(request.roots) ? request.roots.filter(Boolean) : [];
  if (!roots.length) return null;
  const located = locateStores(roots, env);
  if (!located.length) return null;

  const modelKey = request.model || "bge-small-zh";
  let embedder;
  try {
    embedder = await loadEmbedder({ ...request, env, model: modelKey });
  } catch {
    return null;
  }
  if (!embedder) return null;

  const stores = [];
  for (const item of located) {
    try {
      const store = openStore(item.dir, embedder, modelKey);
      if (store) stores.push({ root: item.root, store });
    } catch { /* 这一根的索引坏了或维度不合，别的根还可以 */ }
  }
  if (!stores.length) return null;
  try {
    const queryVec = await embedder.embedQuery(queryText);
    if (!queryVec || queryVec.length !== embedder.dim) return null;
    return { queryVec, stores, k: request.k ?? 10 };
  } catch {
    return null;
  }
}

/** 同步。没有已经准备好的 queryVec 时返回 null，不加载编码器。 */
export function recallVectorDocs(request = {}) {
  const vector = request?.vector;
  if (!vector?.queryVec || !Array.isArray(vector.stores) || !vector.stores.length) return null;
  const skip = request.exclude ? new Set([...SKIP_DIRS, ...request.exclude]) : SKIP_DIRS;
  const docs = [];
  const k = vector.k ?? 10;
  for (const entry of vector.stores) {
    if (!entry?.store || typeof entry.store.search !== "function" || !entry.root) continue;
    let hits = [];
    try { hits = entry.store.search(vector.queryVec, k) || []; } catch { continue; }
    for (const hit of hits) {
      if (!hit || typeof hit.id !== "string" || !(Number(hit.score) > 0)) continue;
      const doc = readMemoryWithinRoot(entry.root, hit.id, skip);
      if (doc) docs.push(doc);
    }
  }
  return docs.length ? { docs } : null;
}

export const vectorCandidateSource = Object.freeze({
  id: "local-file",
  prepare: prepareVectorQuery,
  recall: recallVectorDocs,
});

async function embedSlice(embedder, slice) {
  try {
    const vecs = await embedder.embed(slice.map(item => vectorDocumentText(item.rel, item.text)));
    if (vecs && vecs.length === slice.length) return vecs;
  } catch { /* 整批失败再逐条，一条坏文件不挡住其余 */ }
  const out = [];
  for (const item of slice) {
    try {
      const one = await embedder.embed([vectorDocumentText(item.rel, item.text)]);
      out.push(one && one[0] ? one[0] : null);
    } catch {
      out.push(null);
    }
  }
  return out;
}

/**
 * 按内容哈希增量更新一个根的向量索引。
 * 索引不存在且 create 不为 true 时什么都不建。
 * 嵌入器不可用、模型不一致时不改已有索引，返回原因，不抛错。
 */
export async function updateVectorIndex(root, opts = {}) {
  if (!root || !String(root).trim()) return { ok: false, reason: "error" };
  const dir = opts.dir ? path.resolve(opts.dir) : vectorDir(root);
  const present = vectorIndexPresent(root, dir);
  if (!present && opts.create !== true) return { ok: true, absent: true };

  const modelKey = opts.model || "bge-small-zh";
  const spec = EMBEDDING_MODELS[modelKey];
  if (!spec) return { ok: false, reason: "model" };

  let embedder;
  try { embedder = await loadEmbedder({ ...opts, model: modelKey }); } catch {
    return { ok: false, reason: "unavailable" };
  }
  if (!embedder?.dim) return { ok: false, reason: "unavailable" };
  const dim = embedder.dim;

  const existing = present && opts.rebuild !== true ? readVectorManifest(dir) : null;
  if (
    existing
    && opts.rebuild !== true
    && (existing.model !== modelKey || existing.dim !== dim || existing.queryPrefix !== BGE_QUERY_PREFIX)
  ) {
    return { ok: false, reason: "model-mismatch" };
  }

  let store;
  try {
    store = new LocalFileStore(dir, { dim });
    if (opts.rebuild === true || !present) store.rebuild(dim);
    else store.load();
  } catch {
    return { ok: false, reason: "corrupt" };
  }

  const rootFwd = resolvedRoot(root);
  const skip = opts.exclude ? new Set([...SKIP_DIRS, ...opts.exclude]) : SKIP_DIRS;
  const prevFiles = existing?.files || {};
  const alive = new Set(store.ids());
  const seen = new Set();
  const todo = [];
  const nextFiles = {};
  let unchanged = 0;
  let failed = 0;

  for (const abs of walkMarkdown(root, skip)) {
    const rel = relOf(rootFwd, abs);
    seen.add(rel);
    let buf;
    try { buf = fs.readFileSync(abs); } catch { failed += 1; continue; }
    const hash = sha256(buf);
    const prev = prevFiles[rel];
    if (prev && prev.hash === hash && alive.has(rel)) {
      nextFiles[rel] = { hash };
      unchanged += 1;
      continue;
    }
    let text = buf.toString("utf8");
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    // no_index（人确认写错、或要求只撤下的旧条目）不进向量索引：不嵌入、不进 nextFiles，随后按「文件消失」删掉。
    if (isNoIndex(parseFrontmatter(text))) continue;
    todo.push({ rel, hash, text, isNew: !prev && !alive.has(rel) });
  }

  const batch = Math.max(1, Number(opts.batch) || 8);
  let added = 0;
  let updated = 0;
  for (let i = 0; i < todo.length; i += batch) {
    const slice = todo.slice(i, i + batch);
    const vecs = await embedSlice(embedder, slice);
    for (let j = 0; j < slice.length; j++) {
      const item = slice[j];
      const vec = vecs[j];
      if (!vec) { failed += 1; continue; }
      try {
        store.upsert([{ id: item.rel, vec }]);
        nextFiles[item.rel] = { hash: item.hash };
        if (item.isNew) added += 1;
        else updated += 1;
      } catch {
        failed += 1;
      }
    }
  }

  const removeIds = [];
  for (const id of store.ids()) if (!seen.has(id)) removeIds.push(id);
  if (removeIds.length) store.remove(removeIds);

  const dirty = added || updated || removeIds.length || failed || !existing;
  if (dirty) {
    try {
      store.flush();
      writeVectorManifest(dir, {
        format: FORMAT,
        model: modelKey,
        modelId: spec.model,
        dim,
        queryPrefix: BGE_QUERY_PREFIX,
        files: nextFiles,
      });
    } catch (err) {
      return { ok: false, reason: "error", message: err && err.message ? err.message : String(err) };
    }
  }
  return {
    ok: true,
    absent: false,
    added,
    updated,
    removed: removeIds.length,
    unchanged,
    failed,
    docs: store.stats().count,
  };
}

/** 该根已经有向量索引才更新。没有就不建，也不加载编码器。 */
export async function refreshVectorIfPresent(root, opts = {}) {
  if (!vectorIndexPresent(root, opts.dir)) return { ok: true, absent: true };
  return updateVectorIndex(root, { ...opts, create: false, rebuild: false });
}
