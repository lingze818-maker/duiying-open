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
import { duiyingExtensions } from "./extensions.mjs";

const VERSION = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
const DEFAULT_ROOTS = (process.env.DUIYING_ROOTS || process.cwd())
  .split(";").map(s => s.trim()).filter(Boolean);
const DEFAULT_EXCLUDE = (process.env.DUIYING_EXCLUDE || "")
  .split(";").map(s => s.trim()).filter(Boolean);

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
    description: "向共享记忆库贡献一条记忆（多前端写入协议）。摘要由写入方负责（谁灌的谁写）；原文两种形态二选一：content 落盘灌库，或 source_path 路径标记（原文留原处，库只落薄条目）。channel=来源前端标识（如 zcode/codex/qq-bridge），event=内容事件标签（decision/meeting/insight…自由打）。写入后其他前端即可检索到。**勘误**：人类明确说某条是错的并给出正确内容时，带 correction: true 与 replaces（同根内旧条目的相对路径）——正确条目写入，旧条目立刻撤出检索面（suppress，文件保留可追溯）；purge: true 才物理删除旧文件。缺这两个参数时行为仍是只追加。",
    inputSchema: {
      type: "object",
      properties: {
        summary: { type: "string", description: "记忆摘要（必填，写入方负责；超 40 字自动截标题、全文保留正文）" },
        channel: { type: "string", description: "来源前端标识（必填，如 zcode / codex / qq-bridge）" },
        content: { type: "string", description: "模式 A：原文全文落盘灌库" },
        source_path: { type: "string", description: "模式 B：原文路径标记（原文留原处，库只落薄条目）" },
        event: { type: "string", description: "可选：事件标签（decision / meeting / insight / milestone…自由打）" },
        correction: { type: "boolean", description: "可选：显式勘误。仅在人类明确指出某条记忆是错的、并给出正确内容时使用；必须同时给 replaces" },
        replaces: { type: "string", description: "勘误时必填：同一语料根内被替换旧条目的相对路径（.md），越界/绝对路径/跨根一律拒绝" },
        purge: { type: "boolean", description: "可选：勘误时物理删除旧文件（默认 false——撤出检索面并保留文件便于追溯）" },
        root: { type: "array", items: { type: "string" }, description: "可选：覆盖默认语料根目录（单值数组）" },
      },
      required: ["summary", "channel"],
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

function asBool(v, envName, fallback) {
  if (typeof v === "boolean") return v;
  if (v === 1 || v === "1" || v === "true") return true;
  if (v === 0 || v === "0" || v === "false") return false;
  return flagEnabled(process.env[envName], fallback);
}

export async function callTool(name, args, hooks = {}) {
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
    });
    if (r.gate && r.gate.allow === false) {
      return {
        text: `当前：${r.time.line}\n上浮门控未检索（${r.gate.intent} / ${r.gate.reason}）。自动预取不塞记忆；要查这一句请不带 gate 再调一次。`,
      };
    }
    let text = `当前：${r.time.line}\n命中 ${r.total} 条（显示 ${r.results.length}）\n${r.hint}\n`;
    for (const x of r.results) {
      text += `\n- [${x.date}] ${x.title} —— ${displayPath(x)} (相关度 ${x.score})`;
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
      replaces: args.replaces,
      purge: args.purge,
    });
    if (r.error) return { isError: true, text: r.error };
    try { await refreshVectorIfPresent(root); } catch { /* 入库已经完成；向量补差失败不影响这条笔记的词面检索 */ }
    let text = `✓ 已入库（${r.mode === "inline" ? "落盘灌库" : "路径标记"}）：${path.relative(root, r.file)}\n其他前端连此 MCP 即可检索到这条记忆。`;
    if (r.correction) {
      text += r.correction.action === "purged"
        ? `\n✓ 勘误：旧条目已删除（${r.correction.replaced}）。`
        : `\n✓ 勘误：旧条目已撤出检索面（${r.correction.replaced}，suppress 保留可追溯）。`;
    }
    for (const w of r.warnings) text += `\n⚠️ ${w}`;
    return { text };
  }
  return { isError: true, text: `未知工具: ${name}` };
}

// ---- JSON-RPC over stdio（行分隔）----
function startStdio() {
let buffer = "";
process.stdin.setEncoding("utf8");
let chain = Promise.resolve();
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
    send({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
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
