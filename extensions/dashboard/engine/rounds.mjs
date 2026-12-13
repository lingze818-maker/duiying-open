/**
 * extensions/dashboard/engine/rounds.mjs — 读「每一轮测试的产物」，组一页数据
 *
 * 约定：轮次目录下放证据包那几件（`00-README.md`、`D2-回归表.md`、`metrics.md`），
 * 目录名用可排序的时间戳（如 `2026-12-11T1430`）。可选 `round.json` 写这一轮的来源：
 *
 *   { "source": "production" | "baseline" | "", "note": "…", "generated_at": "…" }
 *
 * 这里只解析、只组装，不另算任何指标——数字全部来自产物原文。解析不到就标「未提供」，
 * 不给默认值、不拿 0 顶替。
 */
import fs from "node:fs";
import path from "node:path";

const readText = (file) => {
  try { return fs.readFileSync(file, "utf8"); } catch { return ""; }
};

const readJson = (file) => {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; }
};

/** 轮次目录按名字排序（约定用可排序时间戳）；只看目录。 */
export function listRounds(dir) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
  catch { return []; }
  return entries
    .filter(e => e.isDirectory())
    .map(e => ({ name: e.name, path: path.join(dir, e.name) }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** 表格行拆成单元格（去掉首尾竖线与单元格内转义）。 */
function cells(line) {
  return line.replace(/^\s*\|/, "").replace(/\|\s*$/, "").split("|").map(s => s.trim());
}

function isTableLine(line) {
  return /^\s*\|/.test(line) && !/^\s*\|?\s*-{3,}/.test(line);
}

/**
 * 从 `00-README.md` 读 D1–D4 的状态行。原文怎么写就怎么留——
 * 「部分（缺：…）」「缺」都不改写成完成。
 */
export function parseStatuses(md) {
  const out = [];
  for (const line of String(md ?? "").split(/\r?\n/)) {
    if (!isTableLine(line)) continue;
    const c = cells(line);
    const m = /^(D\d)\b/.exec(c[0] ?? "");
    if (!m) continue;
    out.push({ code: m[1], label: (c[0] ?? "").replace(/^D\d\s*/, ""), state: c[1] ?? "", note: c[2] ?? "" });
  }
  return out;
}

/** 把 `10/240（4.2%）` 拆成 { hit, total, pct }。 */
export function parseFraction(text) {
  const m = /(\d+)\s*\/\s*(\d+)/.exec(String(text ?? ""));
  if (!m) return null;
  const hit = Number(m[1]);
  const total = Number(m[2]);
  const pct = /（([\d.]+)%）/.exec(String(text ?? ""));
  return { hit, total, pct: pct ? Number(pct[1]) : (total ? Math.round((hit / total) * 1000) / 10 : null) };
}

/**
 * 从 `D2-回归表.md` 读双口径与覆盖率。找不到就 null——不补 0。
 * @returns {null | { code: object, same: object, coverage: object }}
 */
export function parseRegression(md) {
  const text = String(md ?? "");
  if (!text.trim()) return null;
  const out = { code: null, same: null, coverage: null };
  for (const line of text.split(/\r?\n/)) {
    if (isTableLine(line)) {
      const c = cells(line);
      if (/^编码$/.test(c[0] ?? "")) out.code = { top1: parseFraction(c[1]), top5: parseFraction(c[2]) };
      if (/^同物$/.test(c[0] ?? "")) out.same = { top1: parseFraction(c[1]), top5: parseFraction(c[2]) };
    }
    const cov = /覆盖率\s*(\d+)\s*\/\s*(\d+)/.exec(line);
    if (cov) {
      const pct = /（([\d.]+)%）/.exec(line);
      out.coverage = { hit: Number(cov[1]), total: Number(cov[2]), pct: pct ? Number(pct[1]) : null };
    }
  }
  return (out.code || out.same || out.coverage) ? out : null;
}

/**
 * 从 `metrics.md` 读 14 条指标。值、达标线、状态、说明都按原文留——
 * 「缺数据」保持缺数据。
 */
export function parseMetrics(md) {
  const out = [];
  for (const line of String(md ?? "").split(/\r?\n/)) {
    if (!isTableLine(line)) continue;
    const c = cells(line);
    if (!/^[SKTWLE]\d+$/.test(c[0] ?? "")) continue;
    out.push({ id: c[0], group: c[1] ?? "", name: c[2] ?? "", value: c[3] ?? "", target: c[4] ?? "", status: c[5] ?? "", note: c[6] ?? "" });
  }
  return out;
}

/**
 * 记忆可解释召回与商品编码的 Top1/Top5 不是同一套数。
 * 只认轮次目录里单独的 `memory-recall.md`。没有这个文件、文件是空的、
 * 或原文就是「未测 / 未提供」时，返回这个状态——不从 D2 回归表抄数字，也不编一个。
 */
export function readMemoryRecall(roundDir) {
  const text = readText(path.join(roundDir, "memory-recall.md")).replace(/\r\n/g, "\n").trim();
  if (!text || text === "未测" || text === "未提供") {
    return { status: text === "未提供" ? "未提供" : "未测", text: "" };
  }
  return { status: "recorded", text: text.replace(/\s+/g, " ") };
}

/** 读一个轮次目录。缺哪件就标 false，不编内容。 */
export function readRound(roundDir) {
  const manifest = readJson(path.join(roundDir, "round.json"));
  const readme = readText(path.join(roundDir, "00-README.md"));
  const d2 = readText(path.join(roundDir, "D2-回归表.md"));
  const metricsMd = readText(path.join(roundDir, "metrics.md"));
  let mtime = null;
  try { mtime = fs.statSync(roundDir).mtime.toISOString(); } catch { /* 目录消失 */ }
  return {
    id: path.basename(roundDir),
    generatedAt: String(manifest?.generated_at ?? mtime ?? ""),
    // 来源由调用方标；没标就空着，页面上写「来源未标明」，不默认生产。
    source: String(manifest?.source ?? "").trim(),
    sourceNote: String(manifest?.note ?? "").trim(),
    statuses: parseStatuses(readme),
    regression: parseRegression(d2),
    metrics: parseMetrics(metricsMd),
    memoryRecall: readMemoryRecall(roundDir),
    present: { readme: !!readme, regression: !!d2, metrics: !!metricsMd, manifest: !!manifest },
  };
}

/** 两轮之间的变化：只比分子、分母与状态，不算新指标。 */
export function diffRounds(current, previous) {
  if (!current || !previous) return null;
  const pick = (r, key, field) => r?.regression?.[key]?.[field] ?? null;
  const delta = (key, field) => {
    const a = pick(current, key, field);
    const b = pick(previous, key, field);
    if (!a || !b) return null;
    return { hit: a.hit - b.hit, total: a.total - b.total, pct: (a.pct != null && b.pct != null) ? Math.round((a.pct - b.pct) * 10) / 10 : null };
  };
  const statusBefore = new Map((previous.statuses ?? []).map(s => [s.code, s.state]));
  return {
    code: { top1: delta("code", "top1"), top5: delta("code", "top5") },
    same: { top1: delta("same", "top1"), top5: delta("same", "top5") },
    statusChanges: (current.statuses ?? [])
      .map(s => ({ code: s.code, from: statusBefore.get(s.code) ?? "（上一轮没有）", to: s.state }))
      .filter(x => x.from !== x.to),
  };
}

/**
 * 组一页数据：最新一轮 + 上一轮（有才给）。
 * @returns {{ error: string } | { current: object, previous: object|null, diff: object|null, total: number }}
 */
export function buildView(roundsDir) {
  const rounds = listRounds(roundsDir);
  if (!rounds.length) return { error: `没有轮次目录：${roundsDir}` };
  const current = readRound(rounds[rounds.length - 1].path);
  const previous = rounds.length > 1 ? readRound(rounds[rounds.length - 2].path) : null;
  return { current, previous, diff: diffRounds(current, previous), total: rounds.length };
}
