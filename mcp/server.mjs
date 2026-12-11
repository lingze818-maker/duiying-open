#!/usr/bin/env node
/**
 * mcp/server.mjs — 对影记忆上浮的 MCP server（stdio 传输，零依赖）
 *
 * 把引擎暴露为 MCP 工具，任何 MCP 客户端（zcode / claude 系 / 自建 agent）
 * 配置一行 command 即获得"记忆上浮"能力。
 *
 * 配置示例（宿主 MCP 配置）：
 * {
 *   "duiying-memory": {
 *     "command": "node",
 *     "args": ["<本文件路径>"],
 *     "env": { "DUIYING_ROOTS": "D:/记忆库A;D:/记忆库B" }
 *   }
 * }
 *
 * DUIYING_ROOTS：默认语料根，分号分隔（工具参数 root 可逐次覆盖）。
 *
 * 协议：newline-delimited JSON-RPC 2.0（MCP stdio 规约），
 * 实现 initialize / tools/list / tools/call / ping——手写协议子集，无 SDK。
 */
import path from "node:path";
import { readFileSync } from "node:fs";
import { search, runDoctor, displayPath } from "../engine/core.mjs";
import { ingest } from "../engine/ingest.mjs";
import { refreshVectorIfPresent } from "../engine/vector-source.mjs";
import { flagEnabled } from "../engine/lib.mjs";
import {
  SESSION_ACTIONS,
  defaultArchiveRoot,
  dispatchSession,
  searchArchive,
  listSessions,
} from "../engine/session-archive.mjs";
import { duiyingExtensions } from "./extensions.mjs";

const VERSION = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
const DEFAULT_ROOTS = (process.env.DUIYING_ROOTS || process.cwd())
  .split(";").map(s => s.trim()).filter(Boolean);
const DEFAULT_EXCLUDE = (process.env.DUIYING_EXCLUDE || "")
  .split(";").map(s => s.trim()).filter(Boolean);

// ---- 扩展件软加载 ----
// 装了 extensions/compress 就多一个工具；目录不在或加载失败，保持原来的工具集、行为逐位不变。
let extTools = [];
let extCall = null;

/** 尝试加载扩展件。返回 { loaded, names }；任何失败都当作「没装」。 */
export async function loadExtensions() {
  try {
    const mod = await import("../extensions/compress/mcp/register.mjs");
    if (Array.isArray(mod.tools) && mod.tools.length && typeof mod.call === "function") {
      extTools = mod.tools;
      extCall = mod.call;
      return { loaded: true, names: extTools.map(t => t.name) };
    }
  } catch { /* 没装或加载失败：忽略 */ }
  return { loaded: false, names: [] };
}

/** 当前可见的工具表：核心四件 + 已加载的扩展件。 */
export function allTools() {
  return [...TOOLS, ...extTools];
}

// ---- 工具定义 ----
const TOOLS = [
  {
    name: "memory_surface",
    description: "从长期记忆库检索相关记忆线索（路标：一行一条，含日期/标题/出处/联想邻居）。用户提到过去的决定、事件、偏好、对话时调用。返回的线索供你自然引用——除非用户问起，不要主动罗列。",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "检索关键词，逗号分隔多个；含'最近/上周/去年'等时间词自动切时间优先模式" },
        root: { type: "array", items: { type: "string" }, description: "可选：覆盖默认语料根目录" },
        exclude: { type: "array", items: { type: "string" }, description: "可选：追加排除的目录名（默认排除表之外）" },
        limit: { type: "number", description: "可选：最多返回条数（默认 10）" },
        detail: { type: "boolean", description: "可选：附正文命中摘录" },
        gate: { type: "boolean", description: "可选：自动上浮门控。问候、纯情绪、无话题闲聊、短时间内同一句重复则零条且不检索。未传时看环境变量 DUIYING_GATE，默认关——模型主动调用不会被拦住。把本工具当每轮预取时传 true 或设 DUIYING_GATE=1。" },
        rerank: { type: "boolean", description: "可选：词面重排（token 重合 + 子串加分）。未传时看 DUIYING_RERANK，默认开。传 false 关闭。" },
        index: { type: "boolean", description: "可选：使用该根下已有的词法候选索引。未传时看 DUIYING_INDEX，默认开。没有索引、索引损坏或未安装可选召回包时仍全量扫描。传 false 强制全量扫描。" },
        vector: { type: "boolean", description: "可选：在该授权根已有本地向量索引、且本机装了可选嵌入依赖时，把向量近邻并进词面候选。未传时看 DUIYING_VECTOR，默认尝试。索引、依赖或模型不可用时仍只走词面，不报错。传 false 或 DUIYING_VECTOR=0 强制只用词面。" },
      },
      required: ["query"],
    },
  },
  {
    name: "memory_doctor",
    description: "记忆库体检：坏链/近重复/标题质量/沉默清单。只报不修。",
    inputSchema: {
      type: "object",
      properties: {
        root: { type: "array", items: { type: "string" }, description: "可选：覆盖默认语料根目录" },
        exclude: { type: "array", items: { type: "string" }, description: "可选：追加排除的目录名" },
      },
    },
  },
  {
    name: "memory_ingest",
    description: "把一条记忆写进共享记忆库；也用来处理人指出写错或要删掉的旧条目，以及人对知识条目的审核表态。摘要由写入方负责（谁灌的谁写）；原文两种形态二选一：content 落盘灌库，或 source_path 路径标记（原文留原处，库只落薄条目）。channel=来源前端标识（如 zcode/codex/qq-bridge），event=内容事件标签（decision/meeting/insight…自由打）。写入后其他前端即可检索到。\n**人怎么说，就怎么做**（人不需要知道任何参数名，由你来填）：\n- 「这条写错了，改成……」→ correction: true，把正确内容写进 summary 与 content。写错的那条立刻不再被提起，文件留着备查。\n- 「改成……，旧的删掉」「把错误那条删掉」→ 同上，再加 purge: true：写错的那条被删除。\n- 「把这条删掉」「不要这条了」→ removal: true 加 purge: true，不用再写正确内容，也不要编一段。\n- 「先别删，留着」→ removal: true，不带 purge：这条不再被提起，文件保留。\n- 知识条目的审核（人看到一条知识卡或草稿时）：「这条可以了」→ review: \"approve\"；「这条否掉」→ review: \"reject\"；「先别用」→ review: \"pending\"。三种都要同时给 replaces 指向那条。审核只改状态，不改正文、不写新条目；没审过的草稿（review_status: draft）平时不会被检索到，approve 之后才生效。\n- 回滚一条知识：人明确说「旧的作废，改用新写的这条」→ correction: true 写下新版本 + expire_replaced: true，旧的被取代并标为已作废，历史不删。\n**目标是哪一条**：从 memory_surface（或同等检索结果）里找到人说的那一条，把它的相对路径原样填进 replaces；检索结果有多行「库:」时，把那一行的库填进 root。若别的检索结果给的是「库目录/相对路径」拼在一起的形式，取库目录之后的那一段当 replaces、库目录当 root。不要让人提供路径或参数名。\n**写知识草稿时**（不是人要求改错，而是把 AI 候选整理成待审条目）：review_status: draft，entry_kind: knowledge，关系用 relation_type + relation_target（八类：exact／recode／temp_to_formal／pack_diff／variant_config／business_alt／wrong／obsolete，目标必须是同库里已有的条目）。草稿不放给人的检索，等审核。\n**必须停手、向人说明的情况**：没检索到、有几条都可能、人只是含混地提到（「看看这条」「这条好像有点问题」）、或只是你自己觉得可能错了——都不调用本工具，先问清楚。引擎不判断对错，也不代写摘要；没有人的明确表态，不进入覆写、删除或审核。\n**双保险**：correction 与 replaces 都不给，仍是只追加。只给其中一个会拒绝，并且不改库；removal、review 与 replaces 同理。replaces 只接受同一语料根内已有的相对 .md，越界一律拒绝。",
    inputSchema: {
      type: "object",
      properties: {
        summary: { type: "string", description: "写新条目时必填：记忆摘要，写入方负责；超 40 字自动截标题、全文保留正文。只删掉或只撤出旧条目（removal）或只审核（review）时不用给，也不要为了过校验编一段" },
        channel: { type: "string", description: "写新条目时必填：来源前端标识（如 zcode / codex / qq-bridge）。removal、review 时不用给" },
        content: { type: "string", description: "模式 A：原文全文落盘灌库" },
        source_path: { type: "string", description: "模式 B：原文路径标记（原文留原处，库只落薄条目）" },
        event: { type: "string", description: "可选：事件标签（decision / meeting / insight / milestone…自由打）" },
        correction: { type: "boolean", description: "人明确说「写错了，改成……」时给 true，并把正确内容写进 summary 与 content。必须同时给 replaces 指向哪条。只给这一个会拒绝，不改库" },
        removal: { type: "boolean", description: "人明确说「把这条删掉」「不要这条了」或「先别删，留着」时给 true。必须同时给 replaces。不用写正确内容。只给这一个会拒绝，不改库" },
        replaces: { type: "string", description: "要改错、删除或审核的那一条条目：从检索结果里原样取它的相对路径（.md），不要自己拼。越界、绝对路径、跨根一律拒绝。只给这一个会拒绝，不改库" },
        purge: { type: "boolean", description: "人明确说删掉、不要了时给 true：旧文件被删除。默认 false——只撤出检索面，文件保留备查。人没说删就不要给" },
        review: { type: "string", enum: ["approve", "reject", "pending"], description: "人明确表过态才给：approve＝「这条可以了」，reject＝「这条否掉」，pending＝「先别用」。要同时给 replaces。审核只改状态，不改正文、不写新条目；已作废的条目不能再改回来，要靠写新条目取代" },
        review_status: { type: "string", enum: ["draft", "pending", "approved", "rejected", "expired"], description: "写新条目时的初始审核状态。写知识草稿给 draft（草稿不进检索，等审核）；不写就是 approved，与现有条目一致" },
        reviewed_by: { type: "string", description: "可选：谁审的（写进条目的审计痕，不记正文）。不写就记调用来源" },
        entry_kind: { type: "string", enum: ["memory", "product", "knowledge"], description: "可选：条目性质。知识卡与关系条目用 knowledge；真值不能经这里写" },
        relation_type: { type: "string", enum: ["exact", "recode", "temp_to_formal", "pack_diff", "variant_config", "business_alt", "wrong", "obsolete"], description: "可选：同物关系类型，写知识条目时用，必须与 relation_target 成对。wrong／obsolete 不参与检索" },
        relation_target: { type: "string", description: "可选：关系指向的那条条目，同库内已有的相对 .md 路径。必须与 relation_type 成对" },
        alias: { type: "string", description: "可选：别名卡上「人平时怎么叫它」，逗号分隔。写了别名必须同时给 relation_type 与 relation_target——检索时用这些叫法去命中目标条目。只有同物类关系（exact／recode／temp_to_formal／pack_diff）算别名，条目还得是 approved 才生效" },
        column: { type: "string", description: "可选：知识卡归属的共创栏目名。栏目配置在授权根的 knowledge-columns.json，栏目名与其中一栏对上，人审时才找得到该找谁" },
        category: { type: "string", description: "可选：类目。知识卡按类目归档，栏目回填与证据包链卡都按它匹配；写类目规则卡时应当带上" },
        rule: { type: "string", enum: ["brand_pinned", "model_lock", "low_confidence_refuse", "require_exact_code", "category_tendency"], description: "可选：规则卡声明的约束（只写在 knowledge 条目上）。brand_pinned＝客方指定品牌时主推不得换牌；model_lock＝给了精确型号时型号硬约束；low_confidence_refuse＝输入置信度低于阈值时应拒答；require_exact_code＝输入给了精确编码时推荐码必须就是它；category_tendency＝这一类通常选某品牌（倾向不是约束，不进违规判定，品牌走 rule_args 的 to）。审核通过且归属某栏目后在知识侧生效" },
        rule_args: { type: "string", description: "可选：规则参数，格式 k=v;k=v（分号分隔）。如 low_confidence_refuse 的 min=0.6。必须与 rule 同用" },
        applies_to: { type: "string", description: "可选：规则适用范围，格式 k=v;k=v。如 category=某类目 或 brand=某品牌；不写表示不限条件。必须与 rule 同用" },
        snapshot: { type: "boolean", description: "与 review: approve 同用：批准的同时留一版快照（历史不删、可回滚）。快照不上检索面，也不进知识统计；默认不留" },
        expire_replaced: { type: "boolean", description: "人明确说「旧的作废，用新写的取代」时给 true，与 correction 同用：旧条目被取代并标为已作废。人没说要作废就不要给" },
        root: { type: "array", items: { type: "string" }, description: "可选：覆盖默认语料根目录（单值数组）" },
      },
    },
  },
  {
    name: "session_archive",
    description: "会话归档（已有的 append-only JSONL）。action=append 追加消息；compress 把调用方写好的摘要切成当前视图，原文另存后仍可 search 找回（本工具不调用模型、不代写摘要，也不把原文送到外部接口）；search 做子串检索；view 读当前有效视图；read 回放原始事件；list 列出会话文件。默认写在语料根的 .duiying/sessions，不进 Markdown 记忆检索，也不代替 memory_ingest。",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: [...SESSION_ACTIONS],
          description: "append | compress | search | view | read | list",
        },
        session_id: { type: "string", description: "会话标识。append、compress、view、read 必填" },
        messages: {
          type: "array",
          items: { type: "object" },
          description: "append：本批消息，每条含 role 与 content",
        },
        summary: { type: "string", description: "compress：调用方已经写好的摘要。留空会失败，引擎不代写" },
        range: {
          type: "array",
          items: { type: "object" },
          description: "compress：被压缩的原文消息数组",
        },
        query: { type: "string", description: "search：子串，大小写不敏感" },
        limit: { type: "number", description: "search：最多条数，默认 20，上限 100" },
        meta: { type: "object", description: "可选附加信息（来源、压缩标记）" },
        root: {
          type: "array",
          items: { type: "string" },
          description: "可选：语料根。未传 archive_root 时，归档目录是 <根>/.duiying/sessions",
        },
        archive_root: {
          type: "string",
          description: "可选：归档目录。缺省看 DUIYING_ARCHIVE（分号分隔），再缺省用语料根下的 .duiying/sessions。search 与 list 可扫多个；append、compress、view、read 只能有一个",
        },
      },
      required: ["action"],
    },
  },
];

function asList(v, splitRe = /[;；]/) {
  if (typeof v === "string") return v.split(splitRe).map(s => s.trim()).filter(Boolean);
  if (Array.isArray(v)) return v.flatMap(item => asList(String(item), splitRe));
  return [];
}

function rootsOf(root) {
  const list = asList(root);
  return list.length ? list : DEFAULT_ROOTS;
}

function asLimit(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return 10;
  return Math.floor(n);
}

function sessionLimit(v) {
  if (v === undefined || v === null || v === "") return 20;
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return 20;
  return Math.min(100, Math.floor(n));
}

function messageText(content) {
  return typeof content === "string" ? content : JSON.stringify(content);
}

function archiveRootsOf(args) {
  const explicit = asList(args.archive_root);
  if (explicit.length) return explicit;
  const fromEnv = asList(process.env.DUIYING_ARCHIVE);
  if (fromEnv.length) return fromEnv;
  return rootsOf(args.root).map(root => defaultArchiveRoot(root));
}

const SINGLE_SESSION_ACTIONS = new Set(["append", "compress", "view", "read"]);

function formatSessionResult(action, result) {
  if (action === "append") {
    return `✓ 已追加 ${result.appended} 条到会话 ${result.sessionId}\n${result.path}`;
  }
  if (action === "compress") {
    return `✓ 已压缩 ${result.archivedCount} 条原文，摘要已成为当前视图头部。原文仍可 search / read 找回。\n摘要：${result.summaryEvent?.summary ?? ""}\n归档：${result.archivePath}`;
  }
  if (action === "view") {
    const lines = [result.summary ? `摘要：${result.summary}` : "摘要：（无）", `有效消息 ${result.messages.length} 条`];
    for (const m of result.messages) lines.push(`- ${m.role ?? ""}: ${messageText(m.content)}`);
    return lines.join("\n");
  }
  if (action === "read") {
    if (!result.events.length) return `会话 ${result.sessionId} 没有归档事件。`;
    const lines = [`会话 ${result.sessionId} 共 ${result.events.length} 条事件`];
    result.events.forEach((ev, i) => {
      const msgs = (ev.messages ?? []).map(m => `${m.role ?? ""}: ${messageText(m.content)}`).join(" | ");
      lines.push(`- #${i + 1} ${ev.kind ?? "append"} ${ev.at ?? ""}\n  ${msgs}`);
    });
    return lines.join("\n");
  }
  return result.text ?? "";
}

function runSessionArchive(args) {
  const action = String(args.action ?? "").trim();
  if (!SESSION_ACTIONS.includes(action)) {
    return { isError: true, text: "session_archive: action 必须是 append、compress、search、view、read、list" };
  }
  const roots = archiveRootsOf(args);
  if (SINGLE_SESSION_ACTIONS.has(action) && roots.length !== 1) {
    return {
      isError: true,
      text: "session_archive: append、compress、view、read 需要唯一归档目录（传 archive_root，或只留一个语料根）",
    };
  }
  const sessionId = String(args.session_id ?? args.sessionId ?? "").trim();
  if (action === "search") {
    const query = String(args.query ?? "").trim();
    if (!query) return { isError: true, text: "query 不能为空" };
    const limit = sessionLimit(args.limit);
    const rows = [];
    for (const root of roots) {
      for (const hit of searchArchive(root, query, { limit })) {
        rows.push({ root, ...hit });
        if (rows.length >= limit) break;
      }
      if (rows.length >= limit) break;
    }
    if (!rows.length) return { text: "没有命中的会话归档。" };
    let text = `命中 ${rows.length} 条`;
    for (const hit of rows) {
      text += `\n- ${hit.sessionId} @ ${hit.root}\n  ${hit.role ?? ""}: ${hit.content}`;
    }
    return { text };
  }
  if (action === "list") {
    const rows = [];
    for (const root of roots) {
      for (const item of listSessions(root)) rows.push({ root, sessionId: item.sessionId });
    }
    if (!rows.length) return { text: "没有会话归档。" };
    return {
      text: `会话 ${rows.length} 个\n` + rows.map(row => `- ${row.sessionId} @ ${row.root}`).join("\n"),
    };
  }
  const result = dispatchSession(action, {
    archiveRoot: roots[0],
    sessionId,
    messages: args.messages,
    summary: args.summary,
    range: args.range,
    meta: args.meta,
  });
  return { text: formatSessionResult(action, { ...result, sessionId: result.sessionId || sessionId }) };
}

function asBool(v, envName, fallback) {
  if (typeof v === "boolean") return v;
  if (v === 1 || v === "1" || v === "true") return true;
  if (v === 0 || v === "0" || v === "false") return false;
  return flagEnabled(process.env[envName], fallback);
}

export async function callTool(name, args, hooks = {}) {
  // 扩展件先接：只有它声明过、且不是核心工具名时才处理。
  if (extCall && !TOOLS.some(t => t.name === name)) {
    const out = await extCall(name, args, hooks);
    if (out) return out;
  }
  // hooks.nowMs 只给测试钉死检索时刻，不是 MCP 参数。
  const vectorSource = hooks.vectorSource === undefined
    ? duiyingExtensions.vectorCandidateSource
    : hooks.vectorSource;
  const mergeExclude = extra => {
    const list = [...DEFAULT_EXCLUDE];
    for (const e of asList(extra, /[;；,，]/)) if (!list.includes(e)) list.push(e);
    return list.length ? list : undefined;
  };
  if (name === "memory_surface") {
    const query = String(args.query ?? "").trim();
    if (!query) return { isError: true, text: "query 不能为空" };
    const roots = rootsOf(args.root);
    const exclude = mergeExclude(args.exclude);
    const gate = asBool(args.gate, "DUIYING_GATE", false);
    const env = hooks.env || process.env;
    const vectorOn = asBool(args.vector, "DUIYING_VECTOR", true) && flagEnabled(env.DUIYING_VECTOR, true);
    let vector;
    if (vectorOn && vectorSource && typeof vectorSource.prepare === "function") {
      try {
        vector = await vectorSource.prepare({
          roots,
          queryText: query,
          env,
        });
      } catch {
        vector = undefined;
      }
    }
    const r = search({
      roots,
      keywords: query.split(/[,，]/).map(s => s.trim()).filter(Boolean),
      queryText: query,
      limit: asLimit(args.limit),
      detail: args.detail === true || args.detail === "true" || args.detail === 1,
      exclude,
      gate,
      rerank: asBool(args.rerank, "DUIYING_RERANK", true),
      index: asBool(args.index, "DUIYING_INDEX", true),
      vector: vector || undefined,
      nowMs: Number.isFinite(hooks.nowMs) ? hooks.nowMs : undefined,
    });
    if (r.gate && r.gate.allow === false) {
      return {
        text: `当前：${r.time.line}\n上浮门控未检索（${r.gate.intent} / ${r.gate.reason}）。自动预取不塞记忆；要查这一句请不带 gate 再调一次。`,
      };
    }
    let text = `当前：${r.time.line}\n命中 ${r.total} 条（显示 ${r.results.length}）\n${r.hint}\n`;
    for (const x of r.results) {
      // 多个库时路径给库内的相对路径，另起一行写它在哪个库：模型拿路径当 replaces、拿那一行当 root，
      // 不必从「库目录/相对路径」里自己减。单库时与原来一样。
      text += `\n- [${x.date}] ${x.title} —— ${x.root ? x.path : displayPath(x)} (相关度 ${x.score})`;
      if (x.root) text += `\n  库: ${x.root}`;
      if (x.links.length) text += `\n  关联: ${x.links.join(", ")}`;
      if (x.note) text += `\n  ${x.note}`;
      if (x.excerpt) text += `\n  摘录: ${x.excerpt}`;
    }
    if (r.results.length === 0) {
      text = `当前：${r.time.line}\n没有命中的记忆。换更具体的关键词，或扩大 root 范围。`;
    }
    return { text };
  }
  if (name === "memory_doctor") {
    const roots = rootsOf(args.root);
    const { count, report } = runDoctor(roots, mergeExclude(args.exclude));
    if (report.length === 0) return { text: `语料 ${count} 篇 · 体检通过，无警示项` };
    return {
      text: `语料 ${count} 篇 · ${report.length} 项警示：\n` +
        report.map(r => `- [${r.type}] ${r.file} — ${r.detail}`).join("\n") +
        `\n（doctor 只报不修）`,
    };
  }
  if (name === "memory_ingest") {
    const root = rootsOf(args.root)[0];
    const r = ingest({
      root,
      channel: args.channel,
      summary: args.summary,
      content: args.content,
      source_path: args.source_path,
      event: args.event,
      correction: args.correction,
      removal: args.removal,
      replaces: args.replaces,
      purge: args.purge,
      review: args.review,
      review_status: args.review_status,
      reviewed_by: args.reviewed_by,
      entry_kind: args.entry_kind,
      relation_type: args.relation_type,
      relation_target: args.relation_target,
      alias: args.alias,
      column: args.column,
      category: args.category,
      rule: args.rule,
      rule_args: args.rule_args,
      applies_to: args.applies_to,
      snapshot: args.snapshot === true,
      expire_replaced: args.expire_replaced,
    });
    if (r.error) return { isError: true, text: r.error };
    try { await refreshVectorIfPresent(root); } catch { /* 写入已经完成；向量补差失败不影响这条笔记的词面检索 */ }
    if (r.mode === "removal") {
      return {
        text: r.removal.action === "purged"
          ? `✓ 已删除这条记忆（${r.removal.target}）。`
          : `✓ 这条记忆不再被提起（${r.removal.target}）——文件还留着备查。人要是想彻底删除，再说一声「删掉」。`,
      };
    }
    if (r.mode === "review") {
      const label = { approved: "已生效", rejected: "已否掉", pending: "先放着不生效", expired: "已作废" };
      const from = r.review.from === r.review.to ? "" : `（原来是${label[r.review.from] || r.review.from}）`;
      return {
        text: `✓ 这条现在是${label[r.review.to] || r.review.to}${from}：${r.review.target}\n` +
          (r.review.to === "approved"
            ? "审核痕记在条目里（谁、何时），不记正文。这条从下一条检索起就能被提起。"
            : "审核痕记在条目里（谁、何时），不记正文。这条不会被检索提起。"),
      };
    }
    let text = `✓ 已入库（${r.mode === "inline" ? "落盘灌库" : "路径标记"}）：${path.relative(root, r.file)}\n其他前端连此 MCP 即可检索到这条记忆。`;
    if (r.correction) {
      text += r.correction.action === "purged"
        ? `\n✓ 已改好：写错的那条已删除（${r.correction.replaced}）。`
        : `\n✓ 已改好：写错的那条不再被提起（${r.correction.replaced}）——文件还留着备查。`;
    }
    if (r.draft) text += `\n✓ 这条是草稿（review_status: ${r.draft}）：审核通过前不会被检索提起。`;
    for (const w of r.warnings) text += `\n⚠️ ${w}`;
    return { text };
  }
  if (name === "session_archive") {
    try {
      return runSessionArchive(args);
    } catch (error) {
      return { isError: true, text: error.message };
    }
  }
  return { isError: true, text: `未知工具: ${name}` };
}

// ---- JSON-RPC over stdio（行分隔）----
function startStdio() {
let buffer = "";
process.stdin.setEncoding("utf8");
let chain = loadExtensions();
process.stdin.on("data", chunk => {
  buffer += chunk;
  let idx;
  while ((idx = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (line) chain = chain.then(() => handleMessage(line)).catch(() => {});
  }
});
process.stdin.on("end", () => {
  chain.then(() => process.exit(0));
});

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

async function handleMessage(line) {
  let msg;
  try { msg = JSON.parse(line); } catch {
    send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
    return;
  }
  const { id, method, params } = msg;
  if (method === "initialize") {
    send({
      jsonrpc: "2.0", id,
      result: {
        protocolVersion: "2024-11-05", // 固定回本 server 支持的版本，协商由宿主决定
        capabilities: { tools: {} },
        serverInfo: { name: "duiying-memory", version: VERSION },
      },
    });
    return;
  }
  if (method === "notifications/initialized" || method?.startsWith("notifications/")) {
    return; // 通知不回包
  }
  if (method === "ping") {
    send({ jsonrpc: "2.0", id, result: {} });
    return;
  }
  if (method === "tools/list") {
    send({ jsonrpc: "2.0", id, result: { tools: allTools() } });
    return;
  }
  if (method === "tools/call") {
    const name = params?.name;
    const args = params?.arguments ?? {};
    let out;
    try {
      out = await callTool(name, args);
    } catch (e) {
      out = { isError: true, text: `工具执行失败: ${e.message}` };
    }
    send({
      jsonrpc: "2.0", id,
      result: { content: [{ type: "text", text: out.text }], isError: Boolean(out.isError) },
    });
    return;
  }
  if (id !== undefined) {
    send({ jsonrpc: "2.0", id, error: { code: -32601, message: `method not found: ${method}` } });
  }
}

process.stderr.write(`[duiying-memory] v${VERSION} 就绪 · 语料根: ${DEFAULT_ROOTS.map(r => path.basename(r)).join(", ")}\n`);
}

const invokedAsCli = process.argv[1]
  && process.argv[1].replace(/\\/g, "/").endsWith("mcp/server.mjs");
if (invokedAsCli) startStdio();
