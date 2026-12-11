#!/usr/bin/env node
/**
 * engine/ingest.mjs — 多前端写入协议（memory_ingest 的纯函数层）
 *
 * 设计约定（2026-10-18 产品需求定稿）：
 * - 多前端共享同一个记忆库：任何接 MCP 的前端都可贡献记忆
 * - 原文两种形态：content 落盘灌库 / source_path 路径标记（原文留原处，库只落薄条目）
 * - 摘要谁灌的谁写：summary 由写入方负责，引擎不代写——记忆的质量归贡献的意识
 * - 内容分 event 标签（决策/会议/洞察…自由打），来源分 channel 标签（zcode/codex/…自由打）
 * - append-only：只新增不覆盖，slug 冲突自动递增后缀
 *
 * 勘误是后来的例外，不走上面的只追加：必须同时给 correction 与 replaces
 * 才改或删旧条目。两个都不给仍只追加。只给其中一个会拒绝，并且不改库。
 *
 * 只删或只撤是另一种明确的意图：removal 与 replaces 同时给出，才动那条旧条目。
 * 它不需要正确内容——人只说「这条删掉」时，不该为了过校验去编一篇。
 * 默认把旧条目放进沉默，purge 为 true 才物理删除。
 *
 * 审核（review）是第三种：人明确说「这条可以了／这条否掉／先别用」，只改知识条目的
 * review_status 与审核痕（谁、何时），不写新条目、不改正文。非 approved 的条目不进索引、
 * 也不参与生产检索——草稿等审核通过才生效。回滚＝写一条新的取代旧的，并把旧的标为已作废。
 *
 * 写入位置：<root>/ingest/<channel>/<YYYY-MM-DD>-<slug>.md
 * frontmatter 兼容引擎的零依赖 YAML 子集（key: value）。
 */
import fs from "node:fs";
import path from "node:path";
import { refreshIndexIfPresent } from "./candidate-recall.mjs";
import { RELATION_TYPES, REVIEW_STATUSES, reviewStatusOf, canTransitionReview, parseFrontmatter } from "./lib.mjs";
import { COLUMN_RULES, parseRuleArgs } from "./columns.mjs";

/**
 * 统一时间戳：文件名与条目里一律写北京时间（Asia/Shanghai）。
 * 调用方给带时区的 ISO 时换算成本地；给不带时区的字符串时视为本地时间原样取；没给时取当前时刻。
 * 以后扩到别的时区（国际业务），只改这里的 TZ。
 */
const TZ = "Asia/Shanghai";
const TZ_FMT = new Intl.DateTimeFormat("en-CA", {
  timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
});

function localParts(d) {
  const p = Object.fromEntries(TZ_FMT.formatToParts(d).map(x => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, stamp: `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}` };
}

function localTime(iso) {
  if (iso) {
    const s = String(iso).trim();
    if (!/[Zz]$|[+-]\d{2}:?\d{2}$/.test(s)) {
      return { date: s.slice(0, 10), stamp: s.slice(0, 19).replace("T", " ") };
    }
    return localParts(new Date(s));
  }
  return localParts(new Date());
}

/** POSIX 上 path.isAbsolute 不认 Windows 盘符，会把 D:/笔记.md 误判成相对路径。 */
function isAbsolutePath(p) {  if (path.isAbsolute(p)) return true;
  return /^[A-Za-z]:[\\/]/.test(p) || p.startsWith("\\\\");
}

/** 路径段安全化：只保留中英文、数字、- _ 空格；其余压成 -；防 ../ 穿越 */
function safeSegment(s, max = 40) {
  return String(s)
    .trim()
    .replace(/[^\w\u4e00-\u9fa5 -]/g, "-")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, max) || "unknown";
}

/** 标题 slug：用于文件名，保留中英文数字- */
function slugify(s, max = 24) {
  return safeSegment(s, max).toLowerCase() || "memo";
}

/** 改错或只撤时，从旧条目 frontmatter 里撤掉或改写的键。 */
const CORRECTION_KEYS = new Set(["suppress", "suppress_when", "superseded_by", "corrected_at"]);

/** 条目性质（规格 2.2）。truth 不在其中：真值只放在真值根，不经写入接口进运行库。 */
const ENTRY_KINDS = new Set(["memory", "product", "knowledge"]);

/**
 * 目标路径是谁，报错就照谁说。参数名放括号里给接入方看，人只看前半句。
 * replaces 是改错或删除的那条旧条目；relation_target 是同物关系指向的那条，不一定是「旧」的。
 */
const TARGET_WORDS = {
  replaces: {
    field: "目标（replaces）",
    missing: "这条旧条目",
    hint: "请从检索结果里重新取那条的路径；还是找不到，就向人确认是哪一条。",
    untouched: "这次什么也没动",
    empty: "没说是哪一条：要改错或删除，得指出目标条目（replaces 不能为空）。这次什么也没动",
  },
  relation_target: {
    field: "关系目标（relation_target）",
    missing: "关系指向的那条",
    hint: "关系两端都得是库里已有的条目——先写另一条，再来声明关系。",
    untouched: "这次什么也没写",
    empty: "没说是哪一条：关系要指向同库里已有的那条条目（relation_target 不能为空）。这次什么也没写",
  },
  review_target: {
    field: "审核目标（replaces）",
    missing: "要审的那条",
    hint: "请从检索结果里重新取那条的路径。",
    untouched: "这次什么也没动",
    empty: "没说是哪一条：审核要说清审的是哪条条目（replaces 不能为空）。这次什么也没动",
  },
  restore_target: {
    field: "回滚目标（entry）",
    missing: "要回滚的那条",
    hint: "请从检索结果里重新取那条的路径。",
    untouched: "这次什么也没动",
    empty: "没说是哪一条：回滚要说清回到哪条条目的哪一版。这次什么也没动",
  },
  derived_from: {
    field: "派生来源（derived_from）",
    missing: "派生来源指向的那条",
    hint: "派生来源必须是同库已有的条目——原文得先写进库。",
    untouched: "这次什么也没写",
    empty: "没说是哪一条：派生来源要指向同根已有的条目（derived_from 不能为空）。这次什么也没写",
  },
};

/**
 * 目标条目在语料根内的相对路径校验：必须是相对 .md，不许越出根、不进索引目录。
 * 报错先说人听得懂的原因，参数名放在括号里给接入方看。
 */
function withinRootRel(root, p, as = "replaces") {
  const w = TARGET_WORDS[as];
  const raw = String(p ?? "").replace(/\\/g, "/").trim();
  if (!raw) return { error: w.empty };
  if (isAbsolutePath(raw)) {
    return { error: `找不到${w.missing}：${w.field}要填它在记忆库里的相对路径，不接受绝对路径——从检索结果里原样取那条的路径即可。${w.untouched}` };
  }
  if (!raw.toLowerCase().endsWith(".md")) {
    return { error: `这个目标不是一条记忆：${w.field}必须指向一篇 .md 条目。${w.untouched}` };
  }
  const parts = raw.split("/");
  if (parts.some(seg => !seg || seg === "." || seg === "..")) {
    return { error: `这个路径写法不对：${w.field}里不能有空的、. 或 .. 这样的路径段。${w.untouched}` };
  }
  if (parts.some(seg => seg === ".duiying" || seg === "node_modules" || seg === ".git")) {
    return { error: `这个目标不是一条记忆：${w.field}指的是索引或依赖目录里的文件。${w.untouched}` };
  }
  const rootAbs = path.resolve(root);
  const abs = path.resolve(rootAbs, ...parts);
  const rel = path.relative(rootAbs, abs).split(path.sep).join("/");
  if (rel !== raw) return { error: `这条不在当前记忆库里：${w.field}不能越出语料根。别的库里的条目要换对应的根再操作。${w.untouched}` };
  return { rel, abs };
}

/** 目标条目必须已经存在于这个根里；不存在时提示回到检索结果重新取路径。 */
function existingEntry(checked, as = "replaces") {
  let stat = null;
  try { stat = fs.statSync(checked.abs); } catch { /* 下面统一报 */ }
  if (!stat || !stat.isFile()) {
    const w = TARGET_WORDS[as];
    return { error: `没找到${w.missing}：${checked.rel} 不存在。${w.hint}${w.untouched}` };
  }
  return null;
}

/**
 * 把旧条目改成「撤出检索面、留着追溯」：suppress: true + no_index: true + corrected_at。
 * 有继任篇时再写 superseded_by；只撤不换（removal）时没有继任，沿用条目原有的指向。
 * 保留正文原样供人工追溯；检索侧看到 suppress 就整篇剔除，不再输出错误摘录。
 * 只动 frontmatter 的这几个键，其余字节原样。
 */
function suppressEntry(content, { superseded_by, corrected_at }) {
  const add = [
    "suppress: true",
    "no_index: true", // 词面/向量索引都不收它，重建索引时也不会被重新收进去
  ];
  if (superseded_by) add.push(`superseded_by: ${superseded_by}`);
  add.push(`corrected_at: ${corrected_at}`);
  if (!content.startsWith("---\n")) {
    return ["---", ...add, "---", "", content.replace(/^\uFEFF/, "")].join("\n");
  }
  const end = content.indexOf("\n---", 4);
  if (end < 0) return ["---", ...add, "---", "", content].join("\n"); // 未闭合的头部：补一份新的，不动正文
  const head = content.slice(4, end).split("\n");
  const kept = [];
  let droppingList = false;
  for (const line of head) {
    const m = line.match(/^([A-Za-z0-9_\-]+)\s*:/);
    if (m) {
      droppingList = CORRECTION_KEYS.has(m[1].toLowerCase())
        && !(m[1].toLowerCase() === "superseded_by" && !superseded_by);
      if (droppingList) continue;
    } else if (droppingList && /^\s*-\s/.test(line)) {
      continue; // 被撤掉的 key 下面的列表项一并撤掉
    } else {
      droppingList = false;
    }
    kept.push(line);
  }
  return ["---", ...kept, ...add, content.slice(end + 1)].join("\n");
}

/**
 * 只删或只撤一条已有条目：人明确说「删掉」「不要这条了」时走这里。
 * 不需要正确内容，也不新写任何笔记；默认把旧条目放进沉默（文件留着追溯），
 * purge 为 true 才物理删除。路径校验与勘误同一条：同一语料根内已有的相对 .md。
 * @returns {{ file: null, mode: "removal", warnings: string[], removal: { target: string, action: "purged"|"suppressed" } }}
 *          失败时返回 { error }，此时旧条目没动。
 */
function removeEntry(root, replaces, { purge, ingested_at }) {
  const checked = withinRootRel(root, replaces);
  if (checked.error) return { error: checked.error };
  const missing = existingEntry(checked);
  if (missing) return missing;

  const stamp = localTime(ingested_at).stamp;
  const why = err => (err && err.message ? err.message : String(err));
  if (purge) {
    try { fs.unlinkSync(checked.abs); }
    catch (err) { return { error: `没能删除这条记忆（${checked.rel}）：${why(err)}。这次什么也没动，可以稍后再试` }; }
  } else {
    try {
      const before = fs.readFileSync(checked.abs, "utf8");
      fs.writeFileSync(checked.abs, suppressEntry(before, { corrected_at: stamp }), "utf8");
    } catch (err) { return { error: `没能把这条记忆撤出检索面（${checked.rel}）：${why(err)}。这次什么也没动，可以稍后再试` }; }
  }

  // 该根已有词面索引时同步：旧条目要么没了、要么带了 no_index，不该再留在索引里；没有索引就不建。
  try { refreshIndexIfPresent(root, { force: true }); } catch { /* 索引更新失败不影响这次操作；下次检索会全量扫描或再试 */ }
  return { file: null, mode: "removal", warnings: [], removal: { target: checked.rel, action: purge ? "purged" : "suppressed" } };
}

/**
 * 改几个 frontmatter 键：已有的同名键整行替换，缺的追加到头部末尾；drop 列的键连其下的列表项一并删掉。
 * 头部不存在或未闭合时补一份新的，正文原样。其余字节不动。
 * 导出给 scripts/knowledge-columns.mjs 的回填用——同一套写头规则，不再写第二份。
 */
export function setFrontmatterKeys(content, entries, { drop = [] } = {}) {
  const add = entries.map(([k, v]) => `${k}: ${v}`);
  const dropSet = new Set(drop.map(k => k.toLowerCase()));
  const want = new Map(entries.map(([k, v]) => [k.toLowerCase(), v]));
  if (!content.startsWith("---\n")) {
    return ["---", ...add, "---", "", content.replace(/^\uFEFF/, "")].join("\n");
  }
  const end = content.indexOf("\n---", 4);
  if (end < 0) return ["---", ...add, "---", "", content].join("\n");
  const head = content.slice(4, end).split("\n");
  const kept = [];
  const written = new Set();
  let droppingList = false;
  for (const line of head) {
    const m = line.match(/^([A-Za-z0-9_\-]+)\s*:/);
    if (m) {
      const key = m[1].toLowerCase();
      if (dropSet.has(key)) { droppingList = true; continue; }
      if (want.has(key)) {
        kept.push(`${m[1]}: ${want.get(key)}`);
        written.add(key);
        droppingList = false;
        continue;
      }
      droppingList = false;
    } else if (droppingList && /^\s*-\s/.test(line)) {
      continue;
    } else {
      droppingList = false;
    }
    kept.push(line);
  }
  for (const [k, v] of entries) {
    if (!written.has(k.toLowerCase())) kept.push(`${k}: ${v}`);
  }
  return ["---", ...kept, content.slice(end + 1)].join("\n");
}

/** 审核状态给人看的说法。 */
const REVIEW_LABELS = {
  draft: "草稿",
  pending: "待人审",
  approved: "已生效",
  rejected: "被否掉",
  expired: "已作废",
};

/** 人的三种说法 → 落到条目上的状态。 */
const REVIEW_ACTIONS = new Map([
  ["approve", "approved"],
  ["reject", "rejected"],
  ["pending", "pending"],
]);

/**
 * 审核一条知识条目：只改 frontmatter 的 review_status / reviewed_at / reviewed_by，正文与其余字节原样。
 * 历史不删；状态迁移非法时拒绝且不改文件。审计只是这三个键——不记正文。
 * 带 snapshot 时，批准的同时把这条的整份内容复制成一条 no_index 快照（规格 2.6），历史不删。
 * @returns {{ file: null, mode: "review", warnings: string[], review: { target, from, to, snapshot?: string } }}
 */
function reviewEntry(root, target, { action, reviewed_by, ingested_at, snapshot }) {
  const to = REVIEW_ACTIONS.get(action);
  if (!to) {
    return { error: `审核动作只能是 approve（这条可以了）/ reject（这条否掉）/ pending（先别用），收到的是「${action}」。这次什么也没动` };
  }
  const checked = withinRootRel(root, target, "review_target");
  if (checked.error) return { error: checked.error };
  const missing = existingEntry(checked, "review_target");
  if (missing) return { error: missing.error };

  const before = fs.readFileSync(checked.abs, "utf8");
  const from = reviewStatusOf(parseFrontmatter(before));
  if (!canTransitionReview(from, to)) {
    return { error: `这条现在${REVIEW_LABELS[from] || from}，不能直接改成${REVIEW_LABELS[to] || to}——已作废的条目要靠写一条新的取代它，不能把状态改回来。这次什么也没动` };
  }

  const stamp = localTime(ingested_at).stamp;
  const by = String(reviewed_by ?? "").trim() || "unknown";
  const next = setFrontmatterKeys(before, [
    ["review_status", to],
    ["reviewed_at", stamp],
    ["reviewed_by", by],
  ]);
  try { fs.writeFileSync(checked.abs, next, "utf8"); }
  catch (err) { return { error: `没能改这条的状态（${checked.rel}）：${err && err.message ? err.message : String(err)}。这次什么也没动，可以稍后再试` }; }

  // 批准快照（规格 2.6）：只记成快照条目，不新建服务、不建库；快照自己 no_index，不进检索面。
  let snapRel;
  if (snapshot === true) {
    try { snapRel = writeSnapshot(root, checked.rel, next, { reviewed_by: by, stamp }); }
    catch (err) { return { error: `状态已改为${REVIEW_LABELS[to] || to}，但快照没写成（${err && err.message ? err.message : String(err)}）。条目已生效，可稍后重试快照` }; }
  }

  // 该根已有词面索引时同步：转 approved 的要进索引，转出 approved 的要退出去；没有索引就不建。
  try { refreshIndexIfPresent(root, { force: true }); } catch { /* 索引更新失败不影响这次操作；下次检索会补齐 */ }
  return {
    file: null,
    mode: "review",
    warnings: [],
    review: { target: checked.rel, from, to, ...(snapRel ? { snapshot: snapRel } : {}) },
  };
}

/** 快照目录：<root>/knowledge-snapshots/（与 ingest/ 并列，不混进各 channel 的条目里）。 */
const SNAPSHOT_DIR = "knowledge-snapshots";

/** 原条目相对路径 → 快照文件前缀。路径里的分隔符换成 -，避免快照散到子目录。 */
function snapshotSlug(rel) {
  const s = String(rel).replace(/\.md$/i, "").replace(/[\\/]+/g, "-").replace(/[^\w\-.\u4e00-\u9fff]/g, "-");
  return s.slice(0, 60) || "entry";
}

/** 数一数这条已有几版快照，下一版就是 n+1。 */
function nextSnapshotVersion(root, slug) {
  let n = 0;
  try {
    for (const f of fs.readdirSync(path.join(root, SNAPSHOT_DIR))) {
      if (f.startsWith(slug + "-v") && f.endsWith(".md")) n += 1;
    }
  } catch { /* 目录还没有：从 0 起 */ }
  return n + 1;
}

/**
 * 写一条批准快照：把这条条目的整份内容（含它当时的 frontmatter）原样放进正文，
 * 快照自己的头部只记是什么、第几版、何时、谁批准。回滚时剥掉这层头部就是原条目全文。
 * 头部写 suppress + no_index 两个键：快照不上检索面（suppress 管全量路径，no_index 管索引），
 * 也不写 entry_kind——快照不是知识卡，不进周报的知识统计。
 */
function writeSnapshot(root, rel, fullContent, { reviewed_by, stamp }) {
  const slug = snapshotSlug(rel);
  const version = nextSnapshotVersion(root, slug);
  const dir = path.join(root, SNAPSHOT_DIR);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${slug}-v${version}.md`);
  const head = [
    "---",
    "suppress: true",
    "no_index: true",
    `snapshot_of: ${rel}`,
    `snapshot_version: ${version}`,
    `snapshot_at: ${stamp}`,
    `reviewed_by: ${reviewed_by}`,
    "---",
    "",
  ].join("\n");
  fs.writeFileSync(file, head + fullContent, "utf8");
  return path.relative(root, file).split(path.sep).join("/");
}

/** 把快照内容剥掉快照自己的头部，剩下来的就是当时那条条目的全文。 */
function snapshotBody(content) {
  if (!content.startsWith("---\n")) return content;
  const end = content.indexOf("\n---", 4);
  if (end < 0) return content;
  return content.slice(end + 4).replace(/^\r?\n/, "");
}

/**
 * 回滚到某一版批准快照（规格 2.6）。
 * 先给当前版本再留一份快照（回滚本身也可逆），再把那一版原文写回条目，留 recovered 痕。
 * 状态跟着快照走：快照是批准时拍的，回滚回来就是那一版的 approved。
 * @returns {{ file: string, mode: "restore", warnings: string[], restored: object } | { error }}
 */
export function restoreSnapshot(p) {
  const root = p?.root ? String(p.root).trim() : "";
  if (!root) return { error: "root 不能为空" };
  const checked = withinRootRel(root, p.entry, "restore_target");
  if (checked.error) return { error: checked.error };
  const missing = existingEntry(checked, "restore_target");
  if (missing) return { error: missing.error };
  const version = Number(p.version);
  if (!Number.isInteger(version) || version < 1) {
    return { error: "回滚要说清回到第几版：version 从 1 起，取快照条目上的 snapshot_version。这次什么也没动" };
  }
  const slug = snapshotSlug(checked.rel);
  const snapRel = `${SNAPSHOT_DIR}/${slug}-v${version}.md`;
  const snapAbs = path.join(root, SNAPSHOT_DIR, `${slug}-v${version}.md`);
  if (!fs.existsSync(snapAbs)) {
    return { error: `找不到这条的第 ${version} 版快照（${snapRel}）。这次什么也没动` };
  }
  const body = snapshotBody(fs.readFileSync(snapAbs, "utf8"));
  if (!body.trim()) return { error: `第 ${version} 版快照是空的，不能拿来回滚。这次什么也没动` };

  const { stamp } = localTime(p.ingested_at);
  const by = String(p.reviewed_by ?? "").trim() || "unknown";

  // 当前版本先留一份：回滚是可逆的，不是覆盖掉这一段历史。
  let kept;
  try { kept = writeSnapshot(root, checked.rel, fs.readFileSync(checked.abs, "utf8"), { reviewed_by: by, stamp }); }
  catch (err) { return { error: `没能先给当前版本留快照（${err && err.message ? err.message : String(err)}）。这次什么也没动` }; }

  const restored = setFrontmatterKeys(body, [
    ["restored_from", snapRel],
    ["restored_at", stamp],
    ["reviewed_by", by],
  ]);
  try { fs.writeFileSync(checked.abs, restored, "utf8"); }
  catch (err) { return { error: `没能写回条目（${checked.rel}）：${err && err.message ? err.message : String(err)}。当前版本快照已留（${kept}），可稍后重试` }; }
  try { refreshIndexIfPresent(root, { force: true }); } catch { /* 索引失败下次检索会补齐 */ }
  return {
    file: checked.rel,
    mode: "restore",
    warnings: [],
    restored: { entry: checked.rel, version, snapshot: snapRel, kept_as: kept, at: stamp, by },
  };
}

/**
 * 写入一条多前端贡献的记忆。
 * @param {object} p
 * @param {string} p.root        语料根（必填）
 * @param {string} p.channel     来源前端标识（写入新条目时必填，作子目录）
 * @param {string} p.summary     摘要（写入新条目时必填，写入方负责；标题行超 40 字自动截断）
 * @param {string} [p.content]   模式 A：原文落盘（与 source_path 二选一）
 * @param {string} [p.source_path] 模式 B：原文路径标记（与 content 二选一）
 * @param {string} [p.event]     事件标签（自由：decision/meeting/…）
 * @param {string} [p.ingested_at] 注入时间（ISO；缺省 now。测试确定性用）
 * @param {boolean|object} [p.correction] 与 replaces 同时给出才勘误。true，或一个非数组对象。
 * @param {boolean} [p.removal]  与 replaces 同时给出才只删或只撤那条旧条目：不用给 channel、summary 和正确内容。
 * @param {string} [p.replaces]  同根相对 .md。只给意图（correction / removal / review）或只给 replaces 会拒绝且不改库。
 * @param {boolean} [p.purge]    true 才删除旧文件；默认把旧条目放进沉默。
 * @param {"approve"|"reject"|"pending"} [p.review] 人明确表态才给：审核一条已有条目，只改状态，不写新条目。
 * @param {string} [p.review_status] 写新条目时的初始审核状态（draft/pending/approved/rejected/expired）。不写就是 approved。
 * @param {string} [p.reviewed_by] 谁审的（写进条目的审核痕）。审核动作与 expire_replaced 时用。
 * @param {string} [p.entry_kind] 条目性质：memory/product/knowledge。truth 不经这里写。
 * @param {string} [p.relation_type] 同物关系八类之一，必须与 relation_target 成对。
 * @param {string} [p.relation_target] 关系指向的条目：同根相对、已存在的 .md。
 * @param {string} [p.alias]     别名卡的叫法（逗号分隔），必须与同物类关系成对。
 * @param {string} [p.column]    栏目名（规格 2.6）：知识卡归属哪个共创栏目，自由字符串，配置侧校验。
 * @param {string} [p.category]  类目：知识卡按类目归档；栏目回填与证据包链卡都按它匹配。
 * @param {string} [p.rule]      规则卡能声明的约束（brand_pinned / model_lock），只写在知识条目上。
 * @param {boolean} [p.snapshot] 与 review: approve 同用：批准的同时留一条 no_index 快照（规格 2.6）。
 * @param {string} [p.derived_from] 派生来源：同根相对 .md。压缩产物、摘要这类「从某条长出来的」条目用它指回原文，原文不动。
 * @param {boolean} [p.expire_replaced] 与 correction 同用：旧条目被取代的同时标为已作废（回滚）。
 * @returns {{ file: string|null, mode: "inline"|"reference"|"removal"|"review", warnings: string[], correction?: object, removal?: object, review?: object, draft?: string }}
 *          失败时返回 { error }
 */
export function ingest(p) {
  const warnings = [];
  const root = p.root ? String(p.root).trim() : "";
  if (!root) return { error: "root 不能为空" };

  // 改错（correction）与只删/只撤（removal）是两种并列的明确意图，都只认严格的 true，也都靠 replaces 指向目标。
  // 引擎不判断对错，也不读自然语言——意图由调用方在人类明确表态后才给出。
  const correctionArg = p.correction;
  const correction = correctionArg === true
    || (correctionArg !== null && typeof correctionArg === "object" && !Array.isArray(correctionArg));
  if (correction && p.removal === true) {
    return { error: "意图矛盾：改错（correction）与只删或只撤（removal）只能选一个——要写下正确内容用 correction，只删掉或只撤出用 removal。这次什么也没动" };
  }

  // 审核（review）：人明确表态后改一条知识条目的审核状态，不写新条目，也不改正文。
  // 与改错/删除互斥：审核只动状态，改内容用 correction。
  const reviewAction = String(p.review ?? "").trim().toLowerCase();
  if (reviewAction) {
    if (correction || p.removal === true) {
      return { error: "意图矛盾：审核（review）只改知识条目的状态，不改内容也不删条目——要改内容用 correction，要删掉用 removal。这次什么也没动" };
    }
    return reviewEntry(root, p.replaces, {
      action: reviewAction,
      reviewed_by: p.reviewed_by,
      ingested_at: p.ingested_at,
      snapshot: p.snapshot === true,
    });
  }

  // 只删/只撤不写新条目，所以不经过下面 channel / summary / content 的必填校验。
  if (p.removal === true) return removeEntry(root, p.replaces, { purge: p.purge === true, ingested_at: p.ingested_at });

  const channel = safeSegment(p.channel ?? "", 40);
  if (!p.channel || !String(p.channel).trim()) return { error: "要写一条新记忆，得有来源标识（channel 不能为空，如 zcode/codex/qq-bridge）。这次什么也没写" };
  if (!channel) return { error: "channel 清洗后为空" };
  const summary = String(p.summary ?? "").trim();
  if (!summary) {
    return { error: "要写一条新记忆，得有摘要（summary 不能为空）——摘要由写入方负责，谁灌的谁写。人只是要删掉或撤出某一条时用 removal，不用为了过校验编一段。这次什么也没写" };
  }
  const content = typeof p.content === "string" ? p.content.trim() : "";
  let sourcePath = String(p.source_path ?? "").trim();
  if (/[\r\n]/.test(sourcePath)) {
    warnings.push("source_path 含换行，已压成空格后写入，避免撑破 frontmatter");
    sourcePath = sourcePath.replace(/[\r\n]+/g, " ").trim();
  }
  if (!content && !sourcePath) return { error: "content 与 source_path 至少给一个（落盘灌库或路径标记）" };
  if (content && sourcePath) return { error: "content 与 source_path 二选一，不混用" };

  // 条目性质与同物关系（规格 2.2）：受控取值；关系目标必须是同根内已有的 .md。
  // truth 只放在真值根，不经这里写——那是评测数据，不能从写入接口进运行库。
  let entryKind = String(p.entry_kind ?? "").trim().toLowerCase();
  if (entryKind && !ENTRY_KINDS.has(entryKind)) {
    return { error: `entry_kind 只能是 ${[...ENTRY_KINDS].join(" / ")}；truth 只能放在真值根，不能经写入接口进运行库` };
  }
  // 初始审核状态（规格 2.2）：不写就是 approved，现有条目行为不变。草稿写 draft。
  const initialReview = String(p.review_status ?? "").trim().toLowerCase();
  if (initialReview && !REVIEW_STATUSES.has(initialReview)) {
    return { error: `review_status 只能是 ${[...REVIEW_STATUSES].join(" / ")}，收到的是「${initialReview}」。这次什么也没写` };
  }
  const relationType = String(p.relation_type ?? "").trim().toLowerCase();
  const relationTargetRaw = String(p.relation_target ?? "").trim();
  if (relationType && !RELATION_TYPES.has(relationType)) {
    return { error: `relation_type 不认识：${relationType}（受控取值：${[...RELATION_TYPES].join(" / ")}）` };
  }
  if (!relationType && relationTargetRaw) {
    return { error: "给了关系目标（relation_target）却没给关系类型（relation_type）：一条关系要有类型" };
  }
  // 别名（规格 2.2）：别名卡把「人的叫法」映射到一条目标条目，检索时用它扩展查询。
  // 没有目标就没有映射——所以别名必须与关系成对。
  const aliasRaw = String(p.alias ?? "").trim().replace(/[\r\n]+/g, " ");
  if (aliasRaw && !relationType) {
    return { error: "别名（alias）要有目标：别名卡得同时给 relation_type 与 relation_target，检索才知道把叫法映射到哪条。这次什么也没写" };
  }
  // 栏目与规则卡（规格 2.6）：规则受控，且只写在知识条目上；栏目名自由写，配不配得上由栏目配置校验。
  const ruleRaw = String(p.rule ?? "").trim().toLowerCase();
  if (ruleRaw && !COLUMN_RULES.has(ruleRaw)) {
    return { error: `规则（rule）不认识：${ruleRaw}（受控取值：${[...COLUMN_RULES].join(" / ")}）。这次什么也没写` };
  }
  if (ruleRaw && entryKind && entryKind !== "knowledge") {
    return { error: `规则卡只写在知识条目上：带 rule 时 entry_kind 只能是 knowledge，或者不写。这次什么也没写` };
  }
  if (ruleRaw && !entryKind) entryKind = "knowledge";
  const columnRaw = String(p.column ?? "").trim().replace(/[\r\n]+/g, " ");
  // 派生来源：压缩产物、摘要这类条目的来路。只标注，不改原文、不参与检索排序。
  const derivedRaw = String(p.derived_from ?? "").trim();
  let derivedFrom = null;
  if (derivedRaw) {
    const checked = withinRootRel(root, derivedRaw, "derived_from");
    if (checked.error) return { error: checked.error };
    const missing = existingEntry(checked, "derived_from");
    if (missing) return { error: missing.error };
    derivedFrom = checked.rel;
  }
  // 类目：知识卡按类目归档；回填栏目、证据包链卡都靠它，所以写条目时就带上。
  const categoryRaw = String(p.category ?? "").trim().replace(/[\r\n]+/g, " ");
  // 规则参数与适用范围：格式 `k=v;k=v`；必须挂在规则上，不单独存在。
  const ruleArgsRaw = String(p.rule_args ?? "").trim().replace(/[\r\n]+/g, " ");
  const appliesRaw = String(p.applies_to ?? "").trim().replace(/[\r\n]+/g, " ");
  if ((ruleArgsRaw || appliesRaw) && !ruleRaw) {
    return { error: "规则参数（rule_args）与适用范围（applies_to）要挂在一条规则上：先给 rule。这次什么也没写" };
  }
  for (const [label, raw] of [["rule_args", ruleArgsRaw], ["applies_to", appliesRaw]]) {
    if (raw && Object.keys(parseRuleArgs(raw)).length === 0) {
      // 解析不出任何键值对说明格式错了，别把它静默写成一行垃圾。
      return { error: `${label} 的格式是 k=v;k=v（分号分隔），收到的是「${raw}」。这次什么也没写` };
    }
  }
  let relationTarget = null;
  if (relationType) {
    // 关系只写在知识条目上；没写性质时缺省就是 knowledge。
    if (entryKind && entryKind !== "knowledge") {
      return { error: `同物关系只写在知识条目上：带了关系（relation_type）时 entry_kind 只能是 knowledge，或者不写。这次什么也没写` };
    }
    if (!relationTargetRaw) return { error: "关系要有目标：relation_target 不能为空" };
    // 报错按「关系目标」说，不借用改错删除那套「replaces / 旧条目」的说法。
    const checked = withinRootRel(root, relationTargetRaw, "relation_target");
    if (checked.error) return { error: checked.error };
    const missing = existingEntry(checked, "relation_target");
    if (missing) return { error: missing.error };
    relationTarget = checked.rel;
    if (!entryKind) entryKind = "knowledge";
  }

  // 勘误必须同时给出 correction 与 replaces（同根相对 .md）。
  // 两个都不给仍只追加。只给其中一个会拒绝，并且不改库。引擎不判断对错，也不代写摘要。
  const replaces = String(p.replaces ?? "").trim();
  const purge = p.purge === true
    || (correctionArg !== null && typeof correctionArg === "object" && correctionArg.purge === true);
  if (!correction && replaces) {
    return { error: "没说明要对这条旧条目做什么：只给了目标（replaces），没说要改错（correction: true）还是要删掉或撤出（removal: true）。这次什么也没写——普通写入只追加，不替换旧条目" };
  }
  if (correction && !replaces) {
    return { error: "要改错，得指出是哪一条：把那条旧条目的相对路径填进目标（replaces），从检索结果里原样取。这次什么也没改" };
  }
  let oldEntry = null;
  if (correction) {
    const checked = withinRootRel(root, replaces);
    if (checked.error) return { error: checked.error };
    const missing = existingEntry(checked);
    if (missing) return missing;
    oldEntry = checked;
  }

  const { date, stamp } = localTime(p.ingested_at);

  if (sourcePath && !isAbsolutePath(sourcePath)) warnings.push("source_path 为相对路径——按写入方工作区语义记录，未做存在性校验");
  else if (sourcePath && !fs.existsSync(sourcePath)) warnings.push(`source_path 当前不存在：${sourcePath}（仍按标记写入，确认路径拼写）`);

  const dir = path.join(root, "ingest", channel);
  const base = `${date}-${slugify(summary)}`;
  let name = `${base}.md`;
  let fp = path.join(dir, name);
  let n = 2;
  while (fs.existsSync(fp)) { name = `${base}-${n++}.md`; fp = path.join(dir, name); }

  // 标题行必须单行：summary 含换行时压成空格（source_path 同法），否则 `# 标题` 后的行溢出成正文。
  const flatSummary = summary.replace(/[\r\n]+/g, " ").trim();
  if (flatSummary !== summary) warnings.push("summary 含换行，标题已压成空格（完整多行内容保留在正文）");
  const title = flatSummary.length > 40 ? flatSummary.slice(0, 40) : flatSummary;
  if (flatSummary.length > 40) warnings.push(`标题超 40 字已截断（完整摘要保留在正文）——路标式注入建议短摘要`);

  const lines = ["---", `channel: ${channel}`, `ingested_at: ${stamp}`];
  if (entryKind) lines.push(`entry_kind: ${entryKind}`);
  if (initialReview) lines.push(`review_status: ${initialReview}`); // 不写就是 approved，现有条目行为不变
  if (relationType) {
    lines.push(`relation_type: ${relationType}`);
    lines.push(`relation_target: ${relationTarget}`);
    if (aliasRaw) lines.push(`alias: ${aliasRaw}`); // 别名卡：人的叫法 → relation_target 指向的那条
  }
  if (p.event) lines.push(`event: ${safeSegment(p.event, 40).replace(/-/g, "_")}`);
  if (columnRaw) lines.push(`column: ${columnRaw}`); // 栏目归属（规格 2.6）：配置侧校验栏目名与必填人
  if (ruleRaw) lines.push(`rule: ${ruleRaw}`); // 规则卡：brand_pinned / model_lock / low_confidence_refuse / require_exact_code
  if (categoryRaw) lines.push(`category: ${categoryRaw}`); // 类目：知识卡按类目归档，回填与链卡都靠它
  if (ruleArgsRaw) lines.push(`rule_args: ${ruleArgsRaw}`); // 规则参数：min=0.5;allowed=甲牌
  if (appliesRaw) lines.push(`applies_to: ${appliesRaw}`); // 适用范围：category=某类;brand=某牌（空=不限）
  if (sourcePath) lines.push(`source_path: ${sourcePath}`);
  if (derivedFrom) lines.push(`derived_from: ${derivedFrom}`);
  if (oldEntry) lines.push(`corrects: ${oldEntry.rel}`);
  lines.push("---", "", `# ${title}`, "");
  if (summary.length > 40) lines.push(summary, "");
  if (content) lines.push(content, "");
  else lines.push(`> 原文未落库（路径标记模式），见：${sourcePath}`, "");

  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(fp, lines.join("\n"), "utf8");

  // 勘误：新条目已落盘，再撤旧条目；撤不动就把新条目回滚，不留「新条没有、旧条还在」的半截状态。
  let correctionInfo = null;
  if (oldEntry) {
    const newRel = path.relative(path.resolve(root), fp).split(path.sep).join("/");
    try {
      if (purge) fs.unlinkSync(oldEntry.abs);
      else {
        const before = fs.readFileSync(oldEntry.abs, "utf8");
        let after = suppressEntry(before, { superseded_by: newRel, corrected_at: stamp });
        // 回滚：写一条新的取代旧的，同时把旧的标为已作废（规格 2.4）。历史不删，只留状态痕。
        if (p.expire_replaced === true) {
          after = setFrontmatterKeys(after, [
            ["review_status", "expired"],
            ["reviewed_at", stamp],
            ["reviewed_by", String(p.reviewed_by ?? "").trim() || channel],
          ]);
        }
        fs.writeFileSync(oldEntry.abs, after, "utf8");
      }
    } catch (err) {
      try { fs.unlinkSync(fp); } catch { /* 回滚失败也不掩盖原始错误 */ }
      return { error: `改错没完成：处理写错的那条时出错，刚写下的正确条目已撤回，库和操作前一样。细节：${err && err.message ? err.message : String(err)}` };
    }
    correctionInfo = { replaced: oldEntry.rel, action: purge ? "purged" : "suppressed" };
  }

  // 这个根已经有词法索引时，把这次写入带进库的变化更新进去；没有索引就不建。
  // 勘误用 force 重建一次分片：旧条目改了 frontmatter 但文件还在，增量可能把它留在倒排里。
  try { refreshIndexIfPresent(root, oldEntry ? { force: true } : undefined); } catch { /* 索引更新失败不影响入库；下次检索会全量扫描或再试 */ }
  return {
    file: fp,
    mode: content ? "inline" : "reference",
    warnings,
    ...(correctionInfo ? { correction: correctionInfo } : {}),
    ...(initialReview ? { draft: initialReview } : {}),
  };
}

// ---- CLI：node engine/ingest.mjs --root <目录> --channel <前端> --summary <摘要> [--content <正文>|--source-path <路径>] [--event <标签>] ----
// ---- 改错：[--correction --replaces <同根相对.md> [--purge]]；只删或只撤：--removal --replaces <同根相对.md> [--purge] ----
// 脚本化批量灌库用（MCP 之外的第二入口）。JSON 传参：--json '{"root":…,"channel":…,…}'
// 两种处理旧条目的方式都不需要人记参数：人怎么说，调用方照着填——
//   「写错了，改成……」= --correction + 新内容；「旧的删掉」再加 --purge；「把这条删掉」= --removal --purge；「先别删，留着」= --removal。
if (process.argv[1] && process.argv[1].replace(/\\/g, "/").endsWith("engine/ingest.mjs")) {
  const argv = process.argv.slice(2);
  const pick = k => { const i = argv.indexOf(k); return i > -1 ? argv[i + 1] : undefined; };
  let payload;
  if (argv.includes("--json")) {
    try { payload = JSON.parse(pick("--json")); }
    catch (e) { console.error(`✗ --json 不是合法 JSON：${e.message}`); process.exit(1); }
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      console.error("✗ --json 需要一个对象");
      process.exit(1);
    }
  }
  else payload = {
    root: pick("--root"),
    channel: pick("--channel"),
    summary: pick("--summary"),
    content: argv.includes("--content") ? pick("--content") : undefined,
    source_path: argv.includes("--source-path") ? pick("--source-path") : undefined,
    event: pick("--event"),
    correction: argv.includes("--correction") ? true : undefined,
    removal: argv.includes("--removal") ? true : undefined,
    replaces: pick("--replaces"),
    purge: argv.includes("--purge") ? true : undefined,
    review: pick("--review"),
    review_status: pick("--review-status"),
    reviewed_by: pick("--reviewed-by"),
    entry_kind: pick("--entry-kind"),
    relation_type: pick("--relation-type"),
    relation_target: pick("--relation-target"),
    alias: pick("--alias"),
    expire_replaced: argv.includes("--expire-replaced") ? true : undefined,
  };
  const r = ingest(payload);
  if (r.error) { console.error(`✗ ${r.error}`); process.exit(1); }
  if (r.mode === "removal") {
    console.log(r.removal.action === "purged"
      ? `✓ 已删除这条记忆（${r.removal.target}）`
      : `✓ 这条记忆不再被提起（${r.removal.target}）——文件还留着备查`);
  } else if (r.mode === "review") {
    console.log(`✓ 这条现在是${r.review.to}（原来是${r.review.from}）：${r.review.target}`);
  } else {
    console.log(`✓ 已入库（${r.mode === "inline" ? "落盘灌库" : "路径标记"}）：${r.file}`);
    if (r.correction) {
      console.log(r.correction.action === "purged"
        ? `✓ 已改好：写错的那条已删除（${r.correction.replaced}）`
        : `✓ 已改好：写错的那条不再被提起（${r.correction.replaced}）——文件还留着备查`);
    }
    if (r.draft) console.log(`✓ 这条是草稿（review_status: ${r.draft}）：审核通过前不会被检索提起`);
  }
  // 处理旧条目要与写入同批生效：该根已有向量索引时一并补差（没有就不建）。
  if (r.correction || r.removal || r.mode === "review") {
    try {
      const { refreshVectorIfPresent } = await import("./vector-source.mjs");
      await refreshVectorIfPresent(payload.root);
    } catch { /* 向量补差失败不影响这条笔记的词面检索 */ }
  }
  for (const w of r.warnings) console.error(`⚠️ ${w}`);
}
