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
 * 写入位置：<root>/ingest/<channel>/<YYYY-MM-DD>-<slug>.md
 * frontmatter 兼容引擎的零依赖 YAML 子集（key: value）。
 */
import fs from "node:fs";
import path from "node:path";
import { refreshIndexIfPresent } from "./candidate-recall.mjs";
import { RELATION_TYPES } from "./lib.mjs";

/** POSIX 上 path.isAbsolute 不认 Windows 盘符，会把 D:/笔记.md 误判成相对路径。 */
function isAbsolutePath(p) {
  if (path.isAbsolute(p)) return true;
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

  const stamp = (ingested_at || new Date().toISOString()).slice(0, 19).replace("T", " ");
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
 * @param {string} [p.replaces]  同根相对 .md。只给意图（correction / removal）或只给 replaces 会拒绝且不改库。
 * @param {boolean} [p.purge]    true 才删除旧文件；默认把旧条目放进沉默。
 * @returns {{ file: string, mode: "inline"|"reference", warnings: string[], correction?: object }}
 *          只删/只撤时返回 { file: null, mode: "removal", warnings, removal: { target, action } }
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
  const relationType = String(p.relation_type ?? "").trim().toLowerCase();
  const relationTargetRaw = String(p.relation_target ?? "").trim();
  if (relationType && !RELATION_TYPES.has(relationType)) {
    return { error: `relation_type 不认识：${relationType}（受控取值：${[...RELATION_TYPES].join(" / ")}）` };
  }
  if (!relationType && relationTargetRaw) {
    return { error: "给了关系目标（relation_target）却没给关系类型（relation_type）：一条关系要有类型" };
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

  const nowIso = p.ingested_at || new Date().toISOString();
  const date = nowIso.slice(0, 10);
  const stamp = nowIso.slice(0, 19).replace("T", " ");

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
  if (relationType) {
    lines.push(`relation_type: ${relationType}`);
    lines.push(`relation_target: ${relationTarget}`);
  }
  if (p.event) lines.push(`event: ${safeSegment(p.event, 40).replace(/-/g, "_")}`);
  if (sourcePath) lines.push(`source_path: ${sourcePath}`);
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
        fs.writeFileSync(
          oldEntry.abs,
          suppressEntry(before, { superseded_by: newRel, corrected_at: stamp }),
          "utf8",
        );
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
  return { file: fp, mode: content ? "inline" : "reference", warnings, ...(correctionInfo ? { correction: correctionInfo } : {}) };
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
  };
  const r = ingest(payload);
  if (r.error) { console.error(`✗ ${r.error}`); process.exit(1); }
  if (r.mode === "removal") {
    console.log(r.removal.action === "purged"
      ? `✓ 已删除这条记忆（${r.removal.target}）`
      : `✓ 这条记忆不再被提起（${r.removal.target}）——文件还留着备查`);
  } else {
    console.log(`✓ 已入库（${r.mode === "inline" ? "落盘灌库" : "路径标记"}）：${r.file}`);
    if (r.correction) {
      console.log(r.correction.action === "purged"
        ? `✓ 已改好：写错的那条已删除（${r.correction.replaced}）`
        : `✓ 已改好：写错的那条不再被提起（${r.correction.replaced}）——文件还留着备查`);
    }
  }
  // 处理旧条目要与写入同批生效：该根已有向量索引时一并补差（没有就不建）。
  if (r.correction || r.removal) {
    try {
      const { refreshVectorIfPresent } = await import("./vector-source.mjs");
      await refreshVectorIfPresent(payload.root);
    } catch { /* 向量补差失败不影响这条笔记的词面检索 */ }
  }
  for (const w of r.warnings) console.error(`⚠️ ${w}`);
}
