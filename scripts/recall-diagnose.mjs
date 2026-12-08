#!/usr/bin/env node
/**
 * scripts/recall-diagnose.mjs — 召回失败的归因表（规格 2.5）。
 *
 * 判据在 engine/diagnose.mjs（纯函数），这里只读文件、出表。没有通道日志的用例
 * 标「证据不足」，不猜。真实通道日志的接入是后续步骤——现在吃的是调用方给的
 * 冻结日志，格式与评测跑批同构。
 *
 *   node scripts/recall-diagnose.mjs --cases <失败例.json> [--report 归因.md]
 *
 * 失败例文件：
 *   { "version": "…", "cases": [
 *       { case_id, truth_code, channels: { lexical: [码…], vector: [码…] },
 *         pool: [码…], shown: [码…] } ] }
 * channels 按各通道自己的名次排；pool 是融合池；shown 是最终展示的 TopK。
 */
import fs from "node:fs";
import { diagnoseGaps, renderGapReport } from "../engine/diagnose.mjs";

export function diagnoseFile(file) {
  const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  const cases = Array.isArray(parsed) ? parsed : parsed?.cases;
  if (!Array.isArray(cases) || !cases.length) throw new Error("失败例文件里没有 cases 数组");
  const result = diagnoseGaps(cases);
  return { result, version: parsed?.version ?? "" };
}

function arg(name) {
  const i = process.argv.indexOf(name);
  if (i === -1 || i + 1 >= process.argv.length) return "";
  return process.argv[i + 1];
}

function main() {
  const casesFile = arg("--cases");
  const reportFile = arg("--report");
  if (!casesFile) {
    process.stderr.write("用法：node scripts/recall-diagnose.mjs --cases <失败例.json> [--report 归因.md]\n");
    process.exitCode = 1;
    return;
  }
  let out;
  try { out = diagnoseFile(casesFile); }
  catch (err) {
    process.stderr.write(`读不了失败例：${err.message}\n`);
    process.exitCode = 1;
    return;
  }
  const md = renderGapReport(out.result, { version: out.version });
  process.stdout.write(md);
  if (reportFile) fs.writeFileSync(reportFile, md, "utf8");
}

const invoked = process.argv[1] && process.argv[1].replace(/\\/g, "/").endsWith("scripts/recall-diagnose.mjs");
if (invoked) main();
