/**
 * diagnose.mjs — 召回失败的归因（规格 2.5）。
 *
 * 给定一条失败例（真值码没进展示的 TopK）与各路通道的候选日志，判它是哪一类：
 * - miss_all_channels：任何通道的候选里都没有真值码——源头就没召回。
 * - ranked_below_cut：某路有，但没进融合池——被截断线挡在外面。
 * - in_pool_not_ranked：进了融合池，但没进展示的 TopK——排丢了。
 * - insufficient_evidence：没给通道日志，判不了，不猜。
 *
 * 纯函数，不读库、不写库、不碰检索主路径。真实通道日志的接入是后续步骤，
 * 这里只定字段与判据——判据全部可解释，每一类都能说清是哪一步漏的。
 */

/** 四类归因。 */
export const GAP_CLASSES = new Set([
  "miss_all_channels", "ranked_below_cut", "in_pool_not_ranked", "insufficient_evidence",
]);

/**
 * 一条失败例归因。
 * @param {object} p
 * @param {string} p.case_id      用例编号
 * @param {string} p.truth_code   真值码
 * @param {object} [p.channels]   { 通道名: [码…] }，按该通道自己的名次排
 * @param {string[]} [p.pool]     融合池里的码，按融合分排名
 * @param {string[]} [p.shown]    最终展示的 TopK 码
 * @returns {{ case_id, truth_code, gap, reason, source_ranks?, pool_rank?, shown_rank? }}
 */
export function attributeGap({ case_id, truth_code, channels, pool, shown } = {}) {
  const caseId = String(case_id ?? "").trim();
  const truth = String(truth_code ?? "").trim();
  if (!truth) {
    return { case_id: caseId, truth_code: "", gap: "insufficient_evidence", reason: "没给真值码，无从归因" };
  }
  const entries = channels && typeof channels === "object" && !Array.isArray(channels)
    ? Object.entries(channels).filter(([, list]) => Array.isArray(list) && list.length)
    : [];
  if (!entries.length) {
    return { case_id: caseId, truth_code: truth, gap: "insufficient_evidence", reason: "没有通道候选日志，判不了是哪一路漏的" };
  }
  const sourceRanks = entries
    .map(([channel, list]) => ({ channel, rank: list.indexOf(truth) + 1 }))
    .filter(x => x.rank > 0);
  if (!sourceRanks.length) {
    return {
      case_id: caseId, truth_code: truth, gap: "miss_all_channels",
      channels: entries.map(([name]) => name),
      reason: "任何通道的候选里都没有这条真值码",
    };
  }
  const poolList = Array.isArray(pool) ? pool : [];
  const poolRank = poolList.indexOf(truth) + 1;
  if (!poolRank) {
    return {
      case_id: caseId, truth_code: truth, gap: "ranked_below_cut",
      source_ranks: sourceRanks,
      reason: `在 ${sourceRanks.map(r => r.channel).join(" / ")} 里有名次，但没进融合池`,
    };
  }
  const shownList = Array.isArray(shown) ? shown : [];
  const shownRank = shownList.indexOf(truth) + 1;
  if (!shownRank) {
    return {
      case_id: caseId, truth_code: truth, gap: "in_pool_not_ranked",
      source_ranks: sourceRanks, pool_rank: poolRank,
      reason: `进了融合池（第 ${poolRank} 位），但没进展示的 TopK`,
    };
  }
  // 已经在展示里就不是失败例——照实说，不硬塞进三类。
  return {
    case_id: caseId, truth_code: truth, gap: "hit",
    source_ranks: sourceRanks, pool_rank: poolRank, shown_rank: shownRank,
    reason: `已经展示在第 ${shownRank} 位`,
  };
}

/** 批量归因：逐例结果 + 分类计数。 */
export function diagnoseGaps(failures = []) {
  const rows = (Array.isArray(failures) ? failures : []).map(attributeGap);
  const counts = {
    miss_all_channels: 0, ranked_below_cut: 0, in_pool_not_ranked: 0,
    insufficient_evidence: 0, hit: 0,
  };
  for (const r of rows) counts[r.gap] = (counts[r.gap] || 0) + 1;
  return { total: rows.length, counts, rows };
}

const GAP_LABELS = {
  miss_all_channels: "任一路都没召回",
  ranked_below_cut: "进了通道、没进池",
  in_pool_not_ranked: "进了池、没排上",
  insufficient_evidence: "证据不足",
  hit: "已经展示",
};

/** 归因表 markdown：每条一行，分类与原因都在。 */
export function renderGapReport(result, { version } = {}) {
  const c = result.counts;
  const lines = [
    "# 召回诊断",
    "",
    version ? `- 版本：${typeof version === "string" ? version : JSON.stringify(version)}` : "",
    `- 失败例 ${result.total} 条：任一路都没召回 ${c.miss_all_channels} · 进了通道没进池 ${c.ranked_below_cut} · 进了池没排上 ${c.in_pool_not_ranked} · 证据不足 ${c.insufficient_evidence}`,
    result.counts.hit ? `- 另有 ${c.hit} 条其实已经展示（不是失败例）` : "",
    "",
    "| 用例 | 真值码 | 分类 | 通道名次 | 池名次 | 展示名次 | 原因 |",
    "|---|---|---|---|---|---|---|",
    ...result.rows.map(r => {
      const ranks = (r.source_ranks || []).map(x => `${x.channel}#${x.rank}`).join(" / ") || "—";
      return `| ${r.case_id || "—"} | ${r.truth_code || "—"} | ${GAP_LABELS[r.gap] || r.gap} | ${ranks} | ${r.pool_rank ?? "—"} | ${r.shown_rank ?? "—"} | ${r.reason} |`;
    }),
    "",
  ];
  return lines.filter((l, i, arr) => !(l === "" && arr[i - 1] === "")).join("\n");
}
