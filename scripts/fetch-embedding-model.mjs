#!/usr/bin/env node
/**
 * 可选：把公开的量化编码器下载到本机目录。默认不会运行。
 * 必须同时给出 --dir 和 --download。不带 --download 时只打印用法并以 2 退出，不访问网络。
 * 下载的是模型权重，不是笔记。笔记、查询和向量不会上传。
 * 下完后用与 engine/embedding.mjs 相同的体积和 sha256 核对量化文件；不通过则删掉目录。
 *
 *   node scripts/fetch-embedding-model.mjs --dir <模型目录> --download
 */
import fs from "node:fs";
import path from "node:path";
import { verifyLocalEmbeddingModel, DEFAULT_EMBEDDING_WEIGHT } from "../engine/embedding.mjs";

const REPO = "https://huggingface.co/Xenova/bge-small-zh-v1.5/resolve/main";
const FILES = [
  "config.json",
  "tokenizer.json",
  "tokenizer_config.json",
  DEFAULT_EMBEDDING_WEIGHT.file,
];

const args = process.argv.slice(2);
const arg = name => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : "";
};

if (!args.includes("--download")) {
  console.log(`用法：node scripts/fetch-embedding-model.mjs --dir <模型目录> --download
不加 --download 不会访问网络。
默认权重 ${DEFAULT_EMBEDDING_WEIGHT.file}（${DEFAULT_EMBEDDING_WEIGHT.bytes} 字节）
sha256 ${DEFAULT_EMBEDDING_WEIGHT.sha256}
这只下载公开模型文件。检索运行时默认仍离线；校验失败不会改走远程。`);
  process.exit(2);
}

const dir = arg("dir");
if (!dir) {
  console.error("[vec] --download 还需要 --dir <模型目录>");
  process.exit(2);
}

const staging = `${path.resolve(dir)}.partial`;
fs.rmSync(staging, { recursive: true, force: true });
fs.mkdirSync(staging, { recursive: true });

async function pull(rel) {
  const url = `${REPO}/${rel}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${rel} HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  const dest = path.join(staging, ...rel.split("/"));
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, buf);
}

try {
  for (const rel of FILES) {
    console.log(`[vec] 获取 ${rel}`);
    await pull(rel);
  }
  const checked = verifyLocalEmbeddingModel(staging);
  if (!checked.ok) throw new Error(`校验失败（${checked.reason}）`);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.renameSync(staging, path.resolve(dir));
  console.log(`[vec] 已写入 ${path.resolve(dir)} ，sha256 ${checked.sha256}`);
} catch (err) {
  fs.rmSync(staging, { recursive: true, force: true });
  console.error(`[vec] 未留下模型目录：${err.message}`);
  process.exit(1);
}
