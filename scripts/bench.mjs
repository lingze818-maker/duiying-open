#!/usr/bin/env node
/**
 * scripts/bench.mjs — 检索性能基准（库规模 × 查询类型 × 联想扩散）。
 *
 * 只回答一个问题：**一次检索要多久**。跑的是 `search()` 本身，不另写检索路径、
 * 不加缓存、不改排序——量出来的就是线上请求会遇到的延迟。
 *
 * 库是现场生成的虚构夹具（假品牌、假类目、假型号），不读任何客户数据；
 * 默认写入系统临时目录，跑完删掉（`--keep` 保留）。
 *
 * 读法：表里是「单进程、同步、无缓存」下单次请求的延迟。吞吐 ≈ 1000 / 中位 × 进程数，
 * 所以并发能力先由延迟决定，再看能起几个进程。库规模是最大变量——规模翻倍，延迟近似翻倍。
 *
 *   node scripts/bench.mjs [--sizes 200,2000] [--repeat 3] [--limit 10] \
 *        [--index] [--keep] [--json] [--report bench.md]
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { performance } from "node:perf_hooks";
import { search } from "../engine/core.mjs";

const BRANDS = ["甲牌", "乙牌", "丙牌", "丁牌"];
const CATEGORIES = ["尺类", "夹类", "管类", "带类"];
// 正文要真的各不相同：检索前后有近似去重（token 重合 ≥0.75 并成一条），
// 夹具若只差数字会被全并掉，量出来的就不是「库大」而是「库小」。
const NOUNS = ["六角扳手", "内六角螺钉", "平垫圈", "弹簧卡箍", "气动接头", "耐压胶管", "抽芯铆钉", "尼龙扎带", "U形抱箍", "铜衬套"];
const MATERIALS = ["304 不锈钢", "碳钢镀锌", "黄铜", "尼龙 66", "铝合金", "聚四氟"];
const SCENES = ["现场检修", "产线装配", "仓储理货", "设备点检", "故障抢修", "新品打样"];

/** 生成一条虚构商品。 */
function entryText(i) {
  const brand = BRANDS[i % BRANDS.length];
  const category = CATEGORIES[Math.floor(i / BRANDS.length) % CATEGORIES.length];
  const noun = NOUNS[i % NOUNS.length];
  const material = MATERIALS[Math.floor(i / NOUNS.length) % MATERIALS.length];
  const scene = SCENES[Math.floor(i / (NOUNS.length * MATERIALS.length)) % SCENES.length];
  const code = String(i).padStart(6, "0");
  return [
    "---",
    "entry_kind: product",
    `material_code: P${code}`,
    "---",
    "",
    `# ${brand}${noun}${i}号`,
    "",
    `这是一条虚构商品：品牌 ${brand}，类目 ${category}，品名 ${noun}，型号 M-${i}，材质 ${material}。`,
    `规格 25*76*${i % 9 + 1}mm，包装 ${i % 20 + 1} 只每盒，供货周期 ${i % 7 + 1} 天。`,
    `常见于${scene}；${scene === "现场检修" ? "可与同规格件互换" : "按图号领用"}。`,
    "用于性能基准与回归，不含任何真实数据。",
    "",
  ].join("\n");
}

/** 造一个 size 条的虚构库。 */
export function buildBenchLibrary(dir, size) {
  if (!Number.isInteger(size) || size <= 0) throw new Error(`库规模要是正整数：${size}`);
  fs.mkdirSync(dir, { recursive: true });
  for (let i = 0; i < size; i++) {
    fs.writeFileSync(path.join(dir, `p${i}.md`), entryText(i), "utf8");
  }
  return { dir, count: size, queries: queriesFor(size) };
}

/** 三档查询：精确型号（命中 1 条）、品牌（命中约 1/4）、宽泛类目（命中约 1/4）。 */
export function queriesFor(size) {
  const mid = Math.max(1, Math.floor(size / 3));
  return [
    { kind: "exact_model", keywords: [`M-${mid}`] },
    { kind: "brand", keywords: ["乙牌"] },
    { kind: "broad", keywords: ["尺类"] },
  ];
}

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[idx];
}

/**
 * 单组合计时：先跑一次热身（不计入），再跑 repeat 次取中位与 P95。
 * 返回的 hits 是最后一次检索的展示条数，用来看这档查询实际命中多少。
 */
export function benchOne({ root, keywords, useLinks = true, repeat = 3, limit = 10 }) {
  search({ roots: [root], keywords, limit, useLinks });
  const times = [];
  let hits = 0;
  for (let i = 0; i < repeat; i++) {
    const t0 = performance.now();
    const result = search({ roots: [root], keywords, limit, useLinks });
    times.push(performance.now() - t0);
    hits = result.total;
  }
  const sorted = [...times].sort((a, b) => a - b);
  return {
    runs: times.length,
    median: percentile(sorted, 0.5),
    p95: percentile(sorted, 0.95),
    min: sorted[0],
    max: sorted[sorted.length - 1],
    hits,
  };
}

/**
 * 跑完整矩阵。每档规模生成一个独立临时库（跑完按 keep 决定删不删）。
 * linkModes 缺省为 [true, false]：两种都量，因为联想扩散是 O(n²) 那一项。
 */
export function runBench({
  sizes = [200, 2000],
  repeat = 3,
  limit = 10,
  linkModes = [true, false],
  rootBase = os.tmpdir(),
  keep = false,
} = {}) {
  const rows = [];
  const dirs = [];
  try {
    for (const size of sizes) {
      const dir = path.join(rootBase, `duiying-bench-${process.pid}-${size}`);
      dirs.push(dir);
      const { queries } = buildBenchLibrary(dir, size);
      for (const q of queries) {
        for (const useLinks of linkModes) {
          const stats = benchOne({ root: dir, keywords: q.keywords, useLinks, repeat, limit });
          rows.push({ size, kind: q.kind, keywords: q.keywords.join(" "), useLinks, ...stats });
        }
      }
    }
  } finally {
    if (!keep) {
      for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  return { rows, keptDirs: keep ? dirs : [] };
}

const KIND_LABEL = { exact_model: "精确型号", brand: "品牌", broad: "宽泛类目" };

export function renderBench({ rows }) {
  const lines = [];
  lines.push("# 检索性能基准");
  lines.push("");
  lines.push("库规模 × 查询类型 × 联想扩散。**单进程、同步、无缓存**——每行是一个请求的延迟，不是吞吐。");
  lines.push("吞吐 ≈ 1000 / 中位(ms) × 进程数；并发能力先由延迟决定。");
  lines.push("");
  lines.push("| 库规模 | 查询 | 扩散 | 中位(ms) | P95(ms) | 最小 | 最大 | 可见条数 |");
  lines.push("|---|---|---|---|---|---|---|---|");
  for (const r of rows) {
    lines.push(
      `| ${r.size} | ${KIND_LABEL[r.kind] ?? r.kind} | ${r.useLinks ? "开" : "关"} | ${r.median.toFixed(1)} | ` +
      `${r.p95.toFixed(1)} | ${r.min.toFixed(1)} | ${r.max.toFixed(1)} | ${r.hits} |`
    );
  }
  lines.push("");
  lines.push("「可见条数」是近似去重后的结果（正文 token 重合 ≥0.75 会并成一条）。夹具条目同构，共享字段词多，所以会被并到很少几条——这不是库小，是阈值行为；**耗时只跟库规模走，跟可见条数无关**，排序前仍要看到整库。");
  return lines.join("\n") + "\n";
}

function arg(name) {
  const i = process.argv.indexOf(name);
  if (i === -1 || i + 1 >= process.argv.length) return "";
  return process.argv[i + 1];
}

function hasMinisearch() {
  // 可选索引：装了 minisearch 才生效；不装就明说退回全量扫描，不静默假装开了。
  try {
    createRequire(import.meta.url).resolve("minisearch");
    return true;
  } catch {
    process.stderr.write("bench: 没装 minisearch，--index 忽略，按全量扫描计。\n");
    return false;
  }
}

async function main() {
  const sizes = (arg("--sizes") || "200,2000").split(",").map(s => Number(s.trim())).filter(n => n > 0);
  const repeat = Number(arg("--repeat") || 3);
  const limit = Number(arg("--limit") || 10);
  const keep = process.argv.includes("--keep");

  if (process.argv.includes("--index") && hasMinisearch()) {
    // 索引只决定读哪些正文，不缩小候选集；量出来的是「有索引时」的真实延迟。
    const { minisearchBackend } = await import("../engine/recall-minisearch.mjs");
    const { registerCandidateRecall } = await import("../engine/candidate-recall.mjs");
    registerCandidateRecall(minisearchBackend);
  }

  const result = runBench({ sizes, repeat, limit, keep });
  if (process.argv.includes("--json")) {
    process.stdout.write(JSON.stringify(result, null, 1) + "\n");
  } else {
    const md = renderBench(result);
    process.stdout.write(md);
    const out = arg("--report");
    if (out) fs.writeFileSync(out, md, "utf8");
  }
  for (const dir of result.keptDirs) process.stderr.write(`bench: 保留 ${dir}\n`);
}

const invoked = process.argv[1] && process.argv[1].replace(/\\/g, "/").endsWith("scripts/bench.mjs");
if (invoked) {
  main().catch(err => {
    process.stderr.write(`bench: ${err && err.message ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
