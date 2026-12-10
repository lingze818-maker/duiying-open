/**
 * core.mjs — 检索编排层：给定语料根+关键词 → 结构化结果。
 * CLI（surface.mjs）与 MCP server（mcp/server.mjs）共用这一份实现。
 */
import {
  tokenize, buildStats, bm25, timeBoost, hasTimeWord, buildLinks, spread,
  applyMemoryState, doctor, expandSynonyms,
  unigramHits, UNIGRAM_WEIGHT, UNIGRAM_NOTE,
  overlapRatio, isSuppressed, formatLocalDate, memoryKey, joinRoot,
  classifyIntent, anchorKeywords, lexicalScore, isDuplicateQuery, markSurfaced, GATE_TTL_MS,
  isTimeOnlyQuery, supersessionApplies, isInactiveRelation, aliasCardOf,
} from "./lib.mjs";
import { SKIP_DIRS, resolvedRoot, walkMarkdown, readMemoryFile, readMemoryWithinRoot, isTruthEntry, readFrontmatterOnly } from "./scan.mjs";
import { recallCandidates } from "./candidate-recall.mjs";
import { extractKnowledgeCandidates, describeCandidate } from "./knowledge.mjs";
import { diagnoseGaps } from "./diagnose.mjs";
import { checkDecisionNote } from "./decision-rules.mjs";

const NEAR_DUP = 0.75;
const HINT = "除非对方问起或自然相关，不要主动罗列这些记忆。";
/** CLI / MCP 进程内的去重表。测试可传入自己的 gateSession。 */
const defaultGateSession = new Map();

/** 文本输出用：多根时带上根目录，单根仍是相对路径。 */
export function displayPath(result) {
  return joinRoot(result?.root, result?.path ?? "");
}

/** 语料扫描（search 与 runDoctor 共用）。运行侧扫到真值条目即报错——那是配置误配，不静默跳过。 */
function collectDocs(roots, skip) {
  const docs = [];
  for (const root of roots) {
    const rootFwd = resolvedRoot(root);
    for (const file of walkMarkdown(root, skip)) {
      const doc = readMemoryFile(rootFwd, file);
      if (!doc) continue;
      if (isTruthEntry(doc.fm)) {
        throw new Error(`运行侧扫到真值条目：${rootFwd}/${doc.rel}（真值只能放在标了 truth 的库里，见 docs/specs/enterprise-eval-loop.md）`);
      }
      docs.push(doc);
    }
  }
  return docs;
}

/** 字面量摘录。查询里的括号、加号等不得进正则。 */
function hitLine(content, keywords) {
  const lines = content.split(/\r?\n/);
  let start = 0;
  if ((lines[0] || "").replace(/^\uFEFF/, "") === "---") {
    const close = lines.indexOf("---", 1);
    if (close !== -1) start = close + 1;
  }
  for (const kw of keywords) {
    const needle = String(kw).toLowerCase();
    if (!needle) continue;
    for (let i = start; i < lines.length; i++) {
      if (lines[i].toLowerCase().includes(needle)) return lines[i].trim().slice(0, 80);
    }
  }
  return null;
}

/** 时间锚：一次调用同时给出"现在"，省掉 agent 单独查时间的一轮注入。 */
export function timeAnchor(nowMs) {
  const d = new Date(nowMs);
  const weekday = ["星期日", "星期一", "星期二", "星期三", "星期四", "星期五", "星期六"][d.getDay()];
  const hh = d.getHours();
  const period =
    hh < 5 ? "凌晨" : hh < 8 ? "清晨" : hh < 11 ? "上午" :
    hh < 13 ? "中午" : hh < 17 ? "下午" : hh < 19 ? "傍晚" :
    hh < 23 ? "晚上" : "深夜";
  const pad = n => String(n).padStart(2, "0");
  const date = formatLocalDate(d);
  const hm = `${pad(hh)}:${pad(d.getMinutes())}`;
  return {
    iso: d.toISOString(),
    date,
    weekday,
    time: hm,
    period,
    line: `${date} ${weekday} ${period} ${hm}`,
  };
}

/** 同一天再比 mtime，避免两篇都写了同一 date 时丢掉日内先后。 */
function newerBy(a, b) {
  return (a.when.ms - b.when.ms) || (a.mtime - b.mtime);
}

/** 词面命中在前，纯联想在后；组内再比融合分与发生日（无 date 时即 mtime）。 */
function rankCompare(a, b) {
  const group = r => (r.lexical > 0 ? 0 : 1);
  return group(a) - group(b) || b.score - a.score || newerBy(b.d, a.d);
}

/**
 * 近重复只留较新的一条，且只在同一个语料根里比。
 * 重合度与 doctor 相同；必须拿较小集合去比对另一份，不能跟自己比
 * （否则更短的文档一律像 100% 重复）。
 */
function dedupeNear(pool) {
  const kept = [];
  for (const r of pool) {
    const tokens = new Set(r.d.tf.keys());
    const idx = kept.findIndex(k => k.d.root === r.d.root && overlapRatio(k._tok, tokens) >= NEAR_DUP);
    const fresh = { ...r, _tok: tokens };
    if (idx === -1) { kept.push(fresh); continue; }
    const prev = kept[idx];
    const newer = newerBy(r.d, prev.d);
    if (newer > 0 || (newer === 0 && r.score > prev.score)) kept[idx] = fresh;
  }
  kept.sort(rankCompare);
  return kept;
}

function displayTitle(title) {
  return title.length > 40 ? title.slice(0, 39) + "…" : title;
}

function emptySurface(nowMs, gate) {
  return {
    time: timeAnchor(nowMs),
    total: 0,
    hint: HINT,
    results: [],
    ...(gate ? { gate } : {}),
  };
}

/**
 * 多条命中且词面重合不一致时，把重合比例并进融合分。
 * 重合相同则不动分数，时间先验和原来的先后留在原处。
 * 分数仍是融合分的量级，不是 0–1 的另一套分。
 */
function applyLexicalRerank(pool, queryText) {
  if (pool.length < 2 || !String(queryText ?? "").trim()) return;
  for (const r of pool) {
    r.lexScore = lexicalScore(queryText, `${r.d.title}\n${r.d.base}\n${r.d.content}`);
  }
  const maxLex = Math.max(...pool.map(r => r.lexScore));
  const minLex = Math.min(...pool.map(r => r.lexScore));
  if (!(maxLex > 0) || maxLex - minLex < 1e-9) return;
  const maxScore = Math.max(1e-9, ...pool.map(r => r.score));
  for (const r of pool) {
    const lexNorm = r.lexScore / maxLex;
    const fusedNorm = r.score / maxScore;
    // 重合差得越多，越要压过“把同一个词堆很多遍”的融合分。重合相同的项只差在融合分上。
    r.score = maxScore * (0.75 * lexNorm + 0.25 * fusedNorm);
  }
}

/** 向量近邻。单库沿用 {id, score}；按根的 stores 会带上 root，避免同名文件串库。失败则当没有向量。 */
function collectVectorHits(vecCfg) {
  if (!vecCfg?.queryVec) return null;
  const k = vecCfg.k ?? 10;
  try {
    if (Array.isArray(vecCfg.stores) && vecCfg.stores.length) {
      const hits = [];
      for (const entry of vecCfg.stores) {
        if (!entry?.store || typeof entry.store.search !== "function") continue;
        let found = [];
        try { found = entry.store.search(vecCfg.queryVec, k) || []; } catch { continue; }
        const root = entry.root ? resolvedRoot(entry.root) : "";
        for (const hit of found) {
          if (!hit || typeof hit.id !== "string" || !(Number(hit.score) > 0)) continue;
          hits.push(root ? { id: hit.id, score: hit.score, root } : { id: hit.id, score: hit.score });
        }
      }
      hits.sort((a, b) => b.score - a.score);
      return hits.length ? hits : null;
    }
    if (vecCfg.store && typeof vecCfg.store.search === "function") {
      return vecCfg.store.search(vecCfg.queryVec, k);
    }
  } catch {
    return null;
  }
  return null;
}

/** 词法候选里没有的向量近邻补读进来。已经在集合里的不替换。越权路径读不到。 */
function withVectorDocs(docs, vecHits, roots, skip) {
  if (!vecHits?.length) return docs;
  const seen = new Set(docs.map(d => `${d.root}\0${d.rel}`));
  const extra = [];
  const rootList = roots.map(resolvedRoot);
  for (const hit of vecHits) {
    const candidates = hit.root ? [hit.root] : rootList;
    for (const root of candidates) {
      const rootFwd = resolvedRoot(root);
      if (seen.has(`${rootFwd}\0${hit.id}`)) continue;
      const doc = readMemoryWithinRoot(rootFwd, hit.id, skip);
      if (!doc) continue;
      seen.add(`${doc.root}\0${doc.rel}`);
      extra.push(doc);
    }
  }
  return extra.length ? docs.concat(extra) : docs;
}

/**
 * 检索主入口。
 * @param {object} opts
 *   roots: string[]            语料根目录
 *   keywords: string[]         关键词（已切分）
 *   limit?: number             返回条数上限（默认 10）
 *   useLinks?: boolean         联想扩散（默认 true）
 *   detail?: boolean           附命中摘录（默认 false）
 *   nowMs?: number             时间基准（测试注入用）
 *   exclude?: string[]         目录名排除表（默认 SKIP_DIRS；含蒸馏工作区等结构性语料时传）
 *   gate?: boolean             自动上浮门控。默认关。开了才可能零条返回、不扫描。
 *   queryText?: string         门控与去重用的原句。缺省把 keywords 拼起来。
 *   gateSession?: Map          去重表。缺省用本进程一张表。
 *   gateTtlMs?: number         同一句重复上浮的间隔，默认 120 秒。
 *   rerank?: boolean           词面重排。默认开；只有多条且重合度不同才改分数。
 *   index?: boolean            词法候选索引。默认开：根下已有一致索引就用它召回，
 *                              没有、损坏或可选后端没装则全量扫描。传 false 强制全量扫描。
 *   vector?: object|null       可选。{ store, queryVec } 或 { stores: [{root, store}], queryVec }。
 *                              缺省、查询向量缺失或检索抛错时忽略，排序与纯词面一致。
 * @returns {object} { total, hint, results: [{path,root?,title,date,score,links,note?,excerpt?}], gate? }
 *   note 是取代附注，或单字回退时的「按单字近似匹配」。词面或同义词已经有分时不带后者。
 *   多个根时每条带 root（解析后的绝对路径）；path 与 links 相对该根。
 *   只有 gate 打开时才带 gate 字段。
 */

/**
 * 查询前的别名扩展（步骤 4 遗留）：扫各根找已生效的别名卡，命中就返回它指向的目标条目。
 * 只读头部不切全文，几百篇的根扫一遍是毫秒级；最多认 3 张卡，避免一次查询被扩成一串。
 * 别名卡的门槛在 aliasCardOf：知识条目、已生效、带别名、同物类关系、有目标。
 * 这里只负责找卡；加分在 rank 里做——**扩展词不进查询**，免得稀释原词、把原本的第一名挤掉。
 */
function expandByAliases(roots, keywords, skip) {
  const scored = [];
  const query = keywords.map(k => k.toLowerCase().replace(/\s+/g, "")).filter(k => k.length >= 2);
  if (!query.length) return [];
  for (const root of roots) {
    const rootFwd = resolvedRoot(root);
    for (const file of walkMarkdown(rootFwd, skip)) {
      const card = aliasCardOf(readFrontmatterOnly(file));
      if (!card) continue;
      const aliases = card.aliases.map(a => a.toLowerCase().replace(/\s+/g, ""));
      // 按覆盖度排：查询词里有多少个能对上这张卡的别名。一次查询常会碰到多张卡，
      // 只取覆盖最高的几张——短词（规格、单位）会误碰别的卡，按命中数排个序就不会被挤掉。
      const hits = query.filter(q => aliases.some(a => a.includes(q) || q.includes(a))).length;
      if (!hits) continue;
      const doc = readMemoryWithinRoot(rootFwd, card.target, skip);
      if (!doc) continue;
      const rel = String(file).replace(/\\/g, "/").replace(rootFwd + "/", "");
      scored.push({ card: rel, target: card.target, targetTitle: doc.title, hits, ratio: hits / query.length });
    }
  }
  scored.sort((a, b) => (b.ratio - a.ratio) || (b.hits - a.hits));
  return scored.slice(0, 3);
}

export function search(opts) {
  const roots = opts.roots;
  const multiRoot = new Set(roots.map(resolvedRoot)).size > 1;
  let keywords = Array.isArray(opts.keywords) ? opts.keywords.map(k => String(k)) : [];
  const limit = opts.limit ?? 10;
  const useLinks = opts.useLinks ?? true;
  const detail = opts.detail ?? false;
  const nowMs = opts.nowMs ?? Date.now();
  const queryText = String(opts.queryText ?? keywords.join(" "));
  // 向量路（M1.3）：调用方异步预取 queryVec 后传入。search 保持同步。
  // 缺省、或 store.search 抛错时 vecHits 为 null，排序与纯词面一致。
  const vecCfg = opts.vector ?? null;
  let gateInfo = null;
  if (opts.gate) {
    const session = opts.gateSession ?? defaultGateSession;
    const ttl = opts.gateTtlMs ?? GATE_TTL_MS;
    const decision = classifyIntent(queryText);
    let allow = decision.prefetch;
    let reason = decision.reason;
    if (allow && isDuplicateQuery(session, queryText, nowMs, ttl)) {
      allow = false;
      reason = "duplicate";
    }
    if (allow) {
      const anchors = anchorKeywords(keywords);
      if (!anchors.length) {
        allow = false;
        reason = "no_anchor";
      } else {
        keywords = anchors;
      }
    }
    gateInfo = {
      enabled: true,
      allow,
      intent: decision.intent,
      reason,
      session,
    };
    if (!allow) return emptySurface(nowMs, {
      enabled: true, allow: false, intent: decision.intent, reason,
    });
  }
  const skip = opts.exclude ? new Set([...SKIP_DIRS, ...opts.exclude]) : SKIP_DIRS;
  // 知识卡生效后的别名（步骤 4 遗留）：只用来给目标条目定向加分，扩展词不进查询。
  const aliasCards = expandByAliases(roots, keywords, skip);
  const aliasTargets = new Set(aliasCards.map(c => c.target));
  const expanded = expandSynonyms(keywords);
  const silenceQuery = expanded.map(k => k.toLowerCase());
  const qTokens = [...new Set(expanded.flatMap(k => tokenize(k)))];
  const timeMode = hasTimeWord(queryText);
  // 只有时间词时，词面没有锚点，不能等 BM25 命中再加权。按记忆发生日把最近的笔记列出来。
  const timeOnly = isTimeOnlyQuery(queryText);
  const vecHits = timeOnly ? null : collectVectorHits(vecCfg);

  // Layer 2。docs 可以是全量扫描，也可以只是 Layer 1 召回的候选。
  // runUnigram 为 false 时，词面完全没分就返回 null，让调用方改走全量扫描做单字回退。
  function rank(docs, stats, runUnigram) {
  const scored = docs.map((d, idx) => {
    const bm = bm25(qTokens, d, stats);
    let phrase = 0, title = 0;
    for (const kw of expanded) {
      const kl = kw.toLowerCase();
      if (kl.length < 2) continue;
      if (d.base.includes(kl) || d.title.toLowerCase().includes(kl)) title += 1.0;
      const m = d.content.toLowerCase().split(kl).length - 1;
      if (m > 0) phrase += Math.min(m, 5) * 0.4;
    }
    return { d, idx, score: 0, lexical: 0, _bm: bm, _phrase: phrase, _title: title };
  });
  const maxBm = Math.max(1e-9, ...scored.map(r => r._bm));
  const maxPh = Math.max(1e-9, ...scored.map(r => r._phrase));
  const maxTi = Math.max(1e-9, ...scored.map(r => r._title));
  for (const r of scored) {
    // 融合权重：标题整串 ×2.2 > BM25 ×1.5 > 正文短语 ×1.0
    r.score = ((r._title / maxTi) * 2.2 + (r._bm / maxBm) * 1.5 + (r._phrase / maxPh) * 1.0)
      * timeBoost(r.d.when.ms, nowMs, timeMode);
    if (r.score <= 0.01) r.score = 0;
    r.lexical = r.score;
  }

  // 词面（bigram + 同义词）已经有分时，不跑单字、不改排序、不附近似说明。
  // 只问时间是另一条路径，按发生日列笔记，也不要插进单字回退。
  // 语义向量有分时同样跳过单字回退——两路都零分才是「彻底无锚点」。
  if (!timeOnly && !scored.some(r => r.lexical > 0) && !(vecHits?.length)) {
    if (!runUnigram) return null;
    for (const r of scored) {
      const hay = `${r.d.base}\n${r.d.title}\n${r.d.content}`;
      const chars = unigramHits(expanded, hay);
      if (!chars.length) continue;
      const s = chars.length * UNIGRAM_WEIGHT * timeBoost(r.d.when.ms, nowMs, timeMode);
      if (s <= 0.01) continue;
      // lexical 保持 0：真词面命中若与单字同时存在，仍然排在前面。
      r.score = s;
      r.unigram = true;
    }
  }

  // 别名卡命中的目标条目：定向加分到第一。只动这一条的分数，其他条目的相对次序一点不变——
  // 人用别名问的，就是那件东西；但这条加分不外溢，不会把别人的名次挤乱。
  if (aliasTargets.size) {
    const topScore = Math.max(0, ...scored.map(r => r.score));
    for (const r of scored) {
      if (!aliasTargets.has(r.d.rel)) continue;
      r.score = topScore * 1.05;
      r.aliasBoosted = true;
    }
  }

  // 沉默条目与错误/已失效关系条目同等对待：不扩散、也不作为邻居被带出——浮不上来包括联想链。
  const silenced = new Set(
    scored.filter(r => isSuppressed(r.d.fm, silenceQuery) || isInactiveRelation(r.d.fm)).map(r => r.idx),
  );

  // 语义融合（M1.3）：向量候选按 id(=rel) 对回候选文档，语义分是 0~wVec 的**加法项**，
  // 词面绝对分不动——「融合分 ≥ 纯词面分」天然成立（语义只增不减，延续词面优先哲学），
  // 也避免归一化相对分与绝对分混量纲导致同文档分数漂移。
  // 结果带 match 字段（lexical/semantic/both）——不给用户不可解释的排序。
  // 沉默条目不因语义分复活；单字回退分（r.unigram）不与语义分叠加（语义有分时单字根本不跑）。
  if (vecHits?.length && !timeOnly) {
    const unscoped = new Map();
    const scoped = new Map();
    for (const v of vecHits) {
      if (v.root) scoped.set(`${v.root}\0${v.id}`, v.score);
      else if (!unscoped.has(v.id) || v.score > unscoped.get(v.id)) unscoped.set(v.id, v.score);
    }
    const maxVec = Math.max(1e-9, ...vecHits.map(v => v.score));
    const wVec = vecCfg.wVec ?? 0.6;
    for (const r of scored) {
      if (silenced.has(r.idx)) continue;
      const scopedScore = scoped.get(`${r.d.root}\0${r.d.rel}`);
      const raw = scopedScore !== undefined ? scopedScore : unscoped.get(r.d.rel);
      if (raw === undefined || raw <= 0) continue;
      const sem = (raw / maxVec) * wVec;
      r.semantic = sem;
      r.score += sem;
      r.match = r.lexical > 0 ? "both" : "semantic";
    }
  }

  if (timeOnly) {
    for (const r of scored) {
      if (silenced.has(r.idx)) {
        r.score = 0;
        r.lexical = 0;
        continue;
      }
      const boost = timeBoost(r.d.when.ms, nowMs, true);
      r.score = boost;
      r.lexical = boost;
    }
  }

  let links = null;
  if (useLinks) {
    const raw = buildLinks(docs.map(d => new Set(d.tf.keys())));
    // 沉默条目不扩散、也不作为邻居被带出——浮不上来包括联想链。
    links = raw.map((row, i) => silenced.has(i) ? [] : row.filter(([j]) => !silenced.has(j)));
    // 只问时间时按发生日排，联想扩散会把顺序打乱。链仍然留下，供结果里的关联。
    if (!timeOnly) {
      const arr = scored.map(r => silenced.has(r.idx) ? 0 : r.score);
      spread(arr, links);
      scored.forEach((r, i) => { r.score = arr[i]; });
    }
  } else if (!timeOnly) {
    for (const r of scored) if (silenced.has(r.idx)) r.score = 0;
  }

  scored.sort(rankCompare);
  // 词面命中优先于纯联想：邻居可以跟着上来，但不能压过真正写到查询词的记忆。
  const positives = scored.filter(r => r.score > 0 && !silenced.has(r.idx));

  let pool = positives;
  const notes = new Map();
  const docByKey = new Map(docs.map(d => [memoryKey(d), d]));
  // 多段笔记：继任篇没重述的那一条，不沿用整篇 superseded_by 的降权和附注。
  const fmForState = d => {
    const fm = d.fm || new Map();
    const sup = fm.get("superseded_by");
    if (typeof sup !== "string" || !sup) return fm;
    const successor = docByKey.get(memoryKey({ root: d.root, rel: sup }));
    if (!successor) return fm;
    if (supersessionApplies(d.content, successor.content, expanded)) return fm;
    const copy = new Map(fm);
    copy.delete("superseded_by");
    return copy;
  };
  if (positives.length) {
    const { kept, notes: n } = applyMemoryState(
      positives.map(r => ({ rel: r.d.rel, root: r.d.root, score: r.score, fm: fmForState(r.d), idx: r.idx })),
      { query: silenceQuery },
    );
    const scoreOf = new Map(kept.map(k => [k.idx, k.score]));
    pool = positives.filter(r => scoreOf.has(r.idx));
    for (const r of pool) r.score = scoreOf.get(r.idx);
    pool.sort(rankCompare);
    for (const [k, v] of n) notes.set(k, v);
  }

  // 只问时间时顺序就是发生日。词面重排会把正文里碰巧写了时间词的一篇抬到更新的笔记前面。
  if (opts.rerank !== false && !timeOnly) applyLexicalRerank(pool, keywords.join("\n"));

  // 召回诊断（规格 2.5）：各通道内部的原始名次。只走输出层，不参与打分与排序——
  // 算名次用的是各通道自己的分数，排完就丢，不回流到 pool 的顺序。
  const sourceRanks = new Map();
  const noteRank = (idx, channel, rank) => {
    if (!sourceRanks.has(idx)) sourceRanks.set(idx, {});
    const slot = sourceRanks.get(idx);
    if (slot[channel] === undefined) slot[channel] = rank;
  };
  [...scored]
    .filter(r => r.lexical > 0 && !silenced.has(r.idx))
    .sort((a, b) => b.lexical - a.lexical)
    .forEach((r, i) => noteRank(r.idx, "lexical", i + 1));
  if (vecHits?.length) {
    const idxByKey = new Map();
    docs.forEach((d, i) => idxByKey.set(`${d.root}\0${d.rel}`, i));
    const rootList = roots.map(resolvedRoot);
    [...vecHits].sort((a, b) => b.score - a.score).forEach((v, i) => {
      for (const rootFwd of (v.root ? [resolvedRoot(v.root)] : rootList)) {
        const idx = idxByKey.get(`${rootFwd}\0${v.id}`);
        if (idx !== undefined && !silenced.has(idx)) noteRank(idx, "vector", i + 1);
      }
    });
  }

  const visible = dedupeNear(pool);
  const relsByRoot = new Map();
  for (const d of docs) {
    if (!relsByRoot.has(d.root)) relsByRoot.set(d.root, new Set());
    relsByRoot.get(d.root).add(d.rel);
  }
  const top = visible.slice(0, limit);
  // links 必须能在该条的 root 下打开。跨根邻居只参与扩散，不写进链接。
  const linksOf = r => (links ? (links[r.idx] || [])
    .filter(([j]) => docs[j].root === r.d.root)
    .map(([j]) => docs[j].rel) : []);

  const results = top.map(r => {
    const out = {
      path: r.d.rel,
      ...(multiRoot ? { root: r.d.root } : {}),
      title: displayTitle(r.d.title),
      date: r.d.when.iso,
      score: Math.round(r.score * 10) / 10,
      links: linksOf(r),
    };
    if (r.match) out.match = r.match;
    // 召回诊断（规格 2.5）：只在有通道信息时出现；展示的结果都是进了融合池的。
    const ranks = sourceRanks.get(r.idx);
    if (ranks) out.source_rank = ranks;
    out.in_pool = true;
    // 这条是被哪张别名卡带进来的（知识卡生效后才可能有）：给调用方一个可追溯的来路。
    const byCard = aliasCards.find(c => c.target === r.d.rel);
    if (byCard) out.via_alias = byCard.card;
    const sup = r.d.fm.get("superseded_by");
    const note = notes.get(memoryKey(r.d));
    const parts = [];
    if (typeof sup === "string" && sup && relsByRoot.get(r.d.root)?.has(sup) && note) parts.push(note);
    if (r.unigram) parts.push(UNIGRAM_NOTE);
    if (parts.length) out.note = parts.join("；");
    if (detail) out.excerpt = hitLine(r.d.content, expanded) ?? displayTitle(r.d.title);
    return out;
  });
  if (gateInfo?.allow && results.length) markSurfaced(gateInfo.session, queryText, nowMs);
  return {
    time: timeAnchor(nowMs),
    total: visible.length,
    hint: HINT,
    results,
    ...(gateInfo ? { gate: {
      enabled: true,
      allow: true,
      intent: gateInfo.intent,
      reason: gateInfo.reason,
    } } : {}),
  };
  }

  if (opts.index !== false && !timeOnly) {
    const recalled = recallCandidates({
      roots,
      keywords,
      queryText,
      exclude: opts.exclude,
      vector: vecHits ? vecCfg : null,
    });
    if (recalled) {
      const viaIndex = rank(withVectorDocs(recalled.docs, vecHits, roots, skip), recalled.stats, false);
      if (viaIndex) return viaIndex;
    }
  }
  const docs = withVectorDocs(collectDocs(roots, skip), vecHits, roots, skip);
  return rank(docs, buildStats(docs), true);
}

/**
 * doctor 体检（--doctor 与 MCP memory_doctor 共用）。
 * 可选的两类追加报告，都只在给了对应输入时才出，不给时返回与原来逐字段一致：
 * - opts.decisions（采购决策记录）：出一类 knowledge_candidate 候选（规格 2.4），
 *   只产候选，不写库、不生效；写入草稿是 scripts/knowledge-candidates.mjs 的事。
 * - opts.failures（召回失败例 + 通道日志）：出一类 attribution_gap 归因（规格 2.5），
 *   只报归因，不猜、不改检索。
 */
export function runDoctor(roots, exclude, opts = {}) {
  const skip = exclude ? new Set([...SKIP_DIRS, ...exclude]) : SKIP_DIRS;
  const docs = collectDocs(roots, skip).map(d => ({
    rel: d.rel,
    root: d.root,
    title: d.title,
    fm: d.fm,
    content: d.content,
    tokens: new Set(d.tf.keys()),
  }));
  const report = doctor(docs);
  const extra = {};
  const decisions = Array.isArray(opts?.decisions) ? opts.decisions : [];
  if (decisions.length) {
    const candidates = extractKnowledgeCandidates(decisions);
    for (const c of candidates) {
      report.push({ type: "knowledge_candidate", file: describeCandidate(c), detail: c.rule || `${c.from} → ${c.to}` });
    }
    extra.candidates = candidates;
  }
  const failures = Array.isArray(opts?.failures) ? opts.failures : [];
  if (failures.length) {
    const gaps = diagnoseGaps(failures);
    for (const g of gaps.rows) {
      report.push({ type: "attribution_gap", file: g.case_id || "(未给用例编号)", detail: `${g.gap} — ${g.reason}` });
    }
    extra.gaps = gaps;
  }
  // 决策记录体检：只查 `event: decision` 的条目，规则与 scripts/decision-lint.mjs 同一份
  // （engine/decision-rules.mjs）。库里没有决策条目时，报告与原来逐字段一致。
  if (docs.some(d => String(d.fm.get("event") ?? "").trim() === "decision")) {
    const found = [];
    for (const d of docs) {
      if (String(d.fm.get("event") ?? "").trim() !== "decision") continue;
      for (const it of checkDecisionNote(d.content)) {
        found.push({ rel: d.rel, rule: it.rule, message: it.message });
        report.push({ type: "summary_quality", file: d.rel, detail: `${it.rule} ${it.message}` });
      }
    }
    extra.summaryQuality = found;
  }
  return { count: docs.length, report, ...extra };
}
