#!/usr/bin/env node
/**
 * 核对本地编码器目录里的默认量化权重。不联网。
 *   node scripts/verify-embedding-model.mjs --dir <模型目录>
 * 目录里应有 onnx/model_quantized.onnx，体积与 sha256 须与 engine/embedding.mjs 一致。
 * 退出码 0 表示通过。这不表示已经安装可选依赖，也不表示向量检索已经打开。
 */
import { verifyLocalEmbeddingModel, DEFAULT_EMBEDDING_WEIGHT } from "../engine/embedding.mjs";

const args = process.argv.slice(2);
const i = args.indexOf("--dir");
const dir = i >= 0 ? args[i + 1] : "";
if (!dir) {
  console.log(`用法：node scripts/verify-embedding-model.mjs --dir <模型目录>
默认权重：${DEFAULT_EMBEDDING_WEIGHT.file}（${DEFAULT_EMBEDDING_WEIGHT.bytes} 字节）
sha256：${DEFAULT_EMBEDDING_WEIGHT.sha256}`);
  process.exit(2);
}
const result = verifyLocalEmbeddingModel(dir);
if (!result.ok) {
  console.error(`[vec] 本地模型未通过（${result.reason}）`);
  process.exit(1);
}
console.log(`[vec] 通过 ${result.file} sha256 ${result.sha256}`);
