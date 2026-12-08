/**
 * server/enterprise.mjs — 企业记忆库检索服务（M2.5 最小 Web 入口）
 *
 * 一个零依赖 Node HTTP 服务：静态搜索页 + 检索 API + 会话归档 API + 改错/删除 API。
 * 架构纪律：权限在检索之前——身份经 resolveUserRoots 组装根集合，引擎只见授权范围；
 * 每次检索经 AuditLog 记录（谁/何时/查词截断，不记命中原文）。向量路可选：embedder 就绪才启用。
 * 会话归档走 engine/session-archive.mjs 的同一组动作，写在该库的 `.duiying/sessions`。
 * 改错与删除直接调 engine/ingest.mjs（correction/removal + replaces），本文件不另写
 * 覆写或删文件的逻辑；写之前要过该库的写权限（canWrite）。
 * 没有单独的归档页面。
 *
 * 环境变量：
 *   ENTERPRISE_CONFIG   workspace 配置（libs/users），JSON 文件路径（必填）
 *   ENTERPRISE_DATA     记忆根目录映射基准路径（libPaths 相对它解析；默认配置文件所在目录）
 *   ENTERPRISE_VEC      向量存储目录（提供则启用向量路；需已安装可选依赖与模型）
 *   PORT                监听端口（默认 8766）
 *
 * 启动：node server/enterprise.mjs
 */
import { createServer } from "node:http";
import { existsSync, readFileSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { search } from "../engine/core.mjs";
import { resolveUserLibs, resolveUserRoots, canWrite } from "../engine/authz.mjs";
import { AuditLog } from "../engine/audit.mjs";
import { ingest } from "../engine/ingest.mjs";
import { readMemoryWithinRoot } from "../engine/scan.mjs";
import { reviewStatusOf } from "../engine/lib.mjs";
import { createEmbedder } from "../engine/embedding.mjs";
import { LocalFileStore } from "../engine/vector-store.mjs";
import {
  SESSION_ACTIONS,
  defaultArchiveRoot,
  dispatchSession,
  searchArchive,
  listSessions,
} from "../engine/session-archive.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const STATIC_FILE = join(HERE, "static", "index.html");
const WRITE_ACTIONS = new Set(["append", "compress"]);
const SINGLE_ACTIONS = new Set(["append", "compress", "view", "read"]);
const BODY_LIMIT = 1_000_000;
/** 改错/删除/审核的明确意图。参数名只给接入方看，页面上是日常说法。 */
const MEMORY_INTENTS = new Set(["correct", "remove", "approve", "reject", "pending"]);
/** 审核意图：只改知识条目的状态，不写新条目、不改正文。 */
const REVIEW_INTENTS = new Set(["approve", "reject", "pending"]);
/** 审核状态给人看的说法。 */
const REVIEW_LABELS = { approved: "已生效", rejected: "已否掉", pending: "先放着不生效", expired: "已作废", draft: "草稿" };

export function resolveLibPaths(config, dataBase) {
  const libPaths = {};
  for (const [name, cfg] of Object.entries(config?.libs ?? {})) {
    if (typeof cfg.path === "string") libPaths[name] = resolve(dataBase, cfg.path);
  }
  return libPaths;
}

function sessionLimit(v) {
  if (v === undefined || v === null || v === "") return 20;
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return 20;
  return Math.min(100, Math.floor(n));
}

function sendJson(res, status, body) {
  if (res.writableEnded) return;
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

/** 新条目的短标题：取正确内容的第一行，去掉多余标记。 */
function firstLine(text) {
  const line = String(text ?? "").split(/\r?\n/).map(s => s.trim()).find(Boolean) ?? "";
  return line.replace(/^#+\s*/, "");
}

function readJsonBody(req) {
  return new Promise((resolveBody, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", chunk => {
      size += chunk.length;
      if (size > BODY_LIMIT) {
        reject(Object.assign(new Error("请求体过大"), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!raw.trim()) return resolveBody({});
      try { resolveBody(JSON.parse(raw)); }
      catch { reject(Object.assign(new Error("JSON 无法解析"), { status: 400 })); }
    });
    req.on("error", reject);
  });
}

function publicSession(result) {
  const body = { ok: true, action: result.action };
  if (result.lib) body.lib = result.lib;
  if (result.sessionId) body.sessionId = result.sessionId;
  if (result.appended !== undefined) body.appended = result.appended;
  if (result.archivedCount !== undefined) body.archivedCount = result.archivedCount;
  if ("summary" in result) body.summary = result.summary;
  if (result.messages) body.messages = result.messages;
  if (result.events) body.events = result.events;
  if (result.hits) body.hits = result.hits;
  if (result.sessions) body.sessions = result.sessions;
  if (result.note) body.note = result.note;
  return body;
}

/**
 * 可测试的请求处理函数。nowMs 只给测试钉死检索时刻，HTTP 参数改不了它。
 * 不在这里 listen，也不读取 ENTERPRISE_CONFIG——缺配置不会在 import 时退出。
 */
export function createEnterpriseHandler({
  config,
  dataBase,
  audit,
  vecStore = null,
  embedder = null,
  staticHtml,
  nowMs,
} = {}) {
  const libPaths = resolveLibPaths(config, dataBase);
  const auditLog = audit ?? new AuditLog(join(dataBase, "audit", "audit.jsonl"));
  const page = staticHtml ?? readFileSync(STATIC_FILE, "utf8");
  const pinnedNow = Number.isFinite(nowMs) ? nowMs : undefined;

  function identityOf(req, url) {
    return url.searchParams.get("user") ?? req.headers["x-enterprise-user"] ?? "anonymous";
  }

  function readableLibs(user) {
    return resolveUserLibs(user, config).filter(name => typeof libPaths[name] === "string");
  }

  async function handleSearch(req, res, url) {
    const user = identityOf(req, url);
    const q = url.searchParams.get("q") ?? "";
    const libs = resolveUserRoots(user, config, libPaths);
    if (!libs.length) {
      auditLog.logSearch(user, q, []);
      sendJson(res, 200, { results: [], note: "无授权库" });
      return;
    }
    let vector;
    if (vecStore && embedder) {
      try {
        const qv = await embedder.embedQuery(q);
        vector = { store: vecStore, queryVec: qv };
      } catch { /* 向量失败不阻塞词面 */ }
    }
    const r = search({
      roots: libs,
      keywords: q.split(/\s+/).filter(Boolean),
      vector,
      nowMs: pinnedNow,
    });
    // 每条带上库名：页面要用它把「这条」交回写接口；绝对路径不上页面。
    // 知识条目另带 entry_kind 与 review_status（只读）——页面据此决定显不显示审核入口。
    const results = r.results.map(x => {
      const lib = libOf(x, libs);
      const out = { ...x, lib };
      const libRoot = lib ? libPaths[lib] : "";
      if (libRoot) {
        const doc = readMemoryWithinRoot(libRoot, x.path);
        const kind = doc ? String(doc.fm.get("entry_kind") ?? "").trim() : "";
        if (kind) {
          out.entry_kind = kind;
          out.review_status = reviewStatusOf(doc.fm);
        }
      }
      return out;
    });
    auditLog.logSearch(user, q, libs.map(p => relative2(p)));
    sendJson(res, 200, { results, total: r.total });
  }

  /** 一条检索结果属于哪个库：有多根时看 root，单根时就是那一个。 */
  function libOf(result, searchedRoots) {
    const abs = result?.root
      ? String(result.root)
      : (searchedRoots.length === 1 ? String(searchedRoots[0]) : "");
    for (const [name, path] of Object.entries(libPaths)) {
      if (abs === path) return name;
    }
    return "";
  }

  /**
   * 改错与删除：内部只调 engine/ingest.mjs，本文件不碰"怎么改、怎么删"。
   * 请求：{ lib, intent: "correct"|"remove", target, content?, purge? }
   *   intent=correct：人明确说「这条写错了，改成…」；content 是正确内容；purge 才删旧文件。
   *   intent=remove ：人明确说「把这条删掉」或「先别删，留着」；不用 content；purge 才删。
   * 没有明确意图、没有唯一目标、路径不合法、无写权限，一律拒绝并且不改库。
   */
  async function handleMemory(req, res, url) {
    if (req.method !== "POST") {
      sendJson(res, 405, { ok: false, error: "改错与删除请用 POST /api/memory" });
      return;
    }
    const body = await readJsonBody(req);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      sendJson(res, 400, { ok: false, error: "JSON 必须是对象" });
      return;
    }
    const user = identityOf(req, url);
    const lib = String(body.lib ?? "").trim();
    const intent = String(body.intent ?? "").trim();
    const target = String(body.target ?? "").trim();

    if (!intent) {
      sendJson(res, 400, { ok: false, error: "没说清要做什么：改错说「这条写错了，改成…」，删除说「把这条删掉」或「先别删，留着」，审核说「这条可以了」或「这条否掉」" });
      return;
    }
    if (!MEMORY_INTENTS.has(intent)) {
      sendJson(res, 400, { ok: false, error: "不认识的意图：只支持改错（correct）、删除或撤下（remove）、审核（approve／reject／pending）" });
      return;
    }
    if (!lib) {
      sendJson(res, 400, { ok: false, error: "没说是哪个库：请从检索结果里带上它所在的库" });
      return;
    }
    if (!target) {
      sendJson(res, 400, { ok: false, error: "没说是哪一条：请从检索结果里指出目标" });
      return;
    }
    if (body.purge !== undefined && typeof body.purge !== "boolean") {
      sendJson(res, 400, { ok: false, error: "purge 只能是 true 或 false" });
      return;
    }
    if (!readableLibs(user).includes(lib)) {
      sendJson(res, 403, { ok: false, error: "没有这个库的读取权限，什么也没改" });
      return;
    }
    if (!canWrite(user, lib, config)) {
      sendJson(res, 403, { ok: false, error: "没有这个库的写权限，什么也没改" });
      return;
    }
    const root = libPaths[lib];
    if (!root) {
      sendJson(res, 400, { ok: false, error: "这个库还没有配目录，什么也没改" });
      return;
    }
    const purge = body.purge === true;
    const content = typeof body.content === "string" ? body.content.trim() : "";

    if (intent === "correct" && !content) {
      sendJson(res, 400, { ok: false, error: "还没写正确的内容：只说删掉时请选「把这条删掉」，改错要给出改成什么" });
      return;
    }

    let result;
    if (REVIEW_INTENTS.has(intent)) {
      // 审核只改知识条目的状态与审核痕（谁、何时），不写新条目、不改正文。
      result = ingest({ root, review: intent, replaces: target, reviewed_by: user });
    } else if (intent === "correct") {
      const summary = firstLine(content).slice(0, 40) || "改错";
      result = ingest({
        root,
        channel: "enterprise",
        summary,
        content,
        correction: true,
        replaces: target,
        purge,
      });
    } else {
      result = ingest({ root, removal: true, replaces: target, purge });
    }

    if (result.error) {
      sendJson(res, 400, { ok: false, error: result.error });
      return;
    }

    if (REVIEW_INTENTS.has(intent)) {
      const review = result.review;
      // 审计记谁、何时、哪类动作、哪个库、从什么状态到什么状态——不记正文。
      auditLog.append({ user, action: "knowledge-review", lib, from: review.from, to: review.to });
      const label = REVIEW_LABELS[review.to] || review.to;
      const was = review.from === review.to ? "" : `（原来是${REVIEW_LABELS[review.from] || review.from}）`;
      sendJson(res, 200, {
        ok: true,
        lib,
        intent,
        review,
        message: review.to === "approved"
          ? `这条现在是${label}${was}，从下一条检索起就能被提起。`
          : `这条现在是${label}${was}，不会被检索提起。`,
      });
      return;
    }

    const purged = intent === "correct"
      ? result.correction?.action === "purged"
      : result.removal?.action === "purged";
    // 审计只记谁、何时、哪类动作、哪个库——不记被改的原文，也不记新写的内容。
    auditLog.append({
      user,
      action: intent === "correct" ? "memory-correct" : "memory-remove",
      lib,
      purged,
    });
    sendJson(res, 200, {
      ok: true,
      lib,
      intent,
      purged,
      message: intent === "correct"
        ? (purged ? "已改好：写错的那条已删除。" : "已改好：旧的那条不再被提起，文件还留着备查。")
        : (purged ? "已删除这条记忆。" : "这条记忆不再被提起，文件还留着备查。"),
    });
  }

  function relative2(abs) {
    for (const [name, path] of Object.entries(libPaths)) {
      if (abs.startsWith(path)) return name;
    }
    return abs;
  }

  async function handleSession(req, res, url) {
    if (req.method !== "POST") {
      sendJson(res, 405, { ok: false, error: "请用 POST /api/session" });
      return;
    }
    const body = await readJsonBody(req);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      sendJson(res, 400, { ok: false, error: "JSON 必须是对象" });
      return;
    }
    const action = String(body.action ?? "").trim();
    if (!SESSION_ACTIONS.includes(action)) {
      sendJson(res, 400, { ok: false, error: "action 必须是 append、compress、search、view、read、list" });
      return;
    }
    const user = identityOf(req, url);
    const readable = readableLibs(user);
    const lib = body.lib === undefined || body.lib === null ? "" : String(body.lib).trim();
    if (body.lib !== undefined && body.lib !== null && typeof body.lib !== "string") {
      sendJson(res, 400, { ok: false, error: "lib 必须是库名字符串" });
      return;
    }
    let libs = readable;
    if (lib) {
      if (!readable.includes(lib)) {
        sendJson(res, 403, { ok: false, error: "无授权库" });
        return;
      }
      libs = [lib];
    } else if (SINGLE_ACTIONS.has(action)) {
      sendJson(res, 400, { ok: false, error: "lib 必填" });
      return;
    }
    if (!libs.length) {
      sendJson(res, 200, publicSession({
        action,
        hits: action === "search" ? [] : undefined,
        sessions: action === "list" ? [] : undefined,
        note: "无授权库",
      }));
      return;
    }
    if (WRITE_ACTIONS.has(action) && !canWrite(user, libs[0], config)) {
      sendJson(res, 403, { ok: false, error: "无写权限" });
      return;
    }
    const sessionId = String(body.sessionId ?? body.session_id ?? "").trim();
    if (action === "search") {
      const query = String(body.query ?? "").trim();
      if (!query) {
        sendJson(res, 400, { ok: false, error: "query 不能为空" });
        return;
      }
      const limit = sessionLimit(body.limit);
      const hits = [];
      for (const name of libs) {
        for (const hit of searchArchive(defaultArchiveRoot(libPaths[name]), query, { limit })) {
          hits.push({ lib: name, ...hit });
          if (hits.length >= limit) break;
        }
        if (hits.length >= limit) break;
      }
      auditLog.append({
        user, action: "session-search", query: query.slice(0, 200), libs,
      });
      sendJson(res, 200, publicSession({ action, hits }));
      return;
    }
    if (action === "list") {
      const sessions = [];
      for (const name of libs) {
        for (const item of listSessions(defaultArchiveRoot(libPaths[name]))) {
          sessions.push({ lib: name, sessionId: item.sessionId });
        }
      }
      auditLog.append({ user, action: "session-list", libs });
      sendJson(res, 200, publicSession({ action, sessions }));
      return;
    }
    const result = dispatchSession(action, {
      archiveRoot: defaultArchiveRoot(libPaths[libs[0]]),
      sessionId,
      messages: body.messages,
      summary: body.summary,
      range: body.range,
      meta: body.meta,
    });
    if (WRITE_ACTIONS.has(action)) {
      auditLog.logWrite(user, libs[0], { kind: `session-${action}`, sessionId });
    } else {
      auditLog.append({ user, action: `session-${action}`, lib: libs[0], sessionId });
    }
    const payload = {
      action,
      lib: libs[0],
      sessionId: result.sessionId || sessionId,
    };
    if (action === "append") payload.appended = result.appended;
    if (action === "compress") {
      payload.archivedCount = result.archivedCount;
      payload.summary = result.summaryEvent?.summary ?? null;
    }
    if (action === "view") {
      payload.summary = result.summary;
      payload.messages = result.messages;
    }
    if (action === "read") payload.events = result.events;
    sendJson(res, 200, publicSession(payload));
  }

  return async function handle(req, res) {
    const url = new URL(req.url, `http://${req.headers.host || "127.0.0.1"}`);
    try {
      if (url.pathname === "/" || url.pathname === "/index.html") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(page);
        return;
      }
      if (url.pathname === "/api/search") return await handleSearch(req, res, url);
      if (url.pathname === "/api/health") {
        sendJson(res, 200, {
          ok: true,
          cwd: process.cwd(),
          libPaths,
          vector: !!vecStore,
          sessionArchive: true,
        });
        return;
      }
      if (url.pathname === "/api/session") return await handleSession(req, res, url);
      if (url.pathname === "/api/memory") return await handleMemory(req, res, url);
      sendJson(res, 404, { error: "not found" });
    } catch (error) {
      const validation = /^session-(archive|compress):/.test(error.message || "");
      sendJson(res, error.status || (validation ? 400 : 500), { ok: false, error: error.message });
    }
  };
}

async function startCli() {
  const argv = process.argv.slice(2);
  const argOf = (name, fallback) => {
    const i = argv.indexOf(`--${name}`);
    return i >= 0 ? argv[i + 1] : fallback;
  };
  const configPath = argOf("config", process.env.ENTERPRISE_CONFIG);
  const port = Number(argOf("port", process.env.PORT ?? 8766));
  if (!configPath || !existsSync(configPath)) {
    console.error("enterprise: 需要 --config <workspace.json 路径>（或环境变量 ENTERPRISE_CONFIG）");
    process.exit(1);
  }
  const config = JSON.parse(readFileSync(configPath, "utf8"));
  const dataBase = resolve(argOf("data", process.env.ENTERPRISE_DATA ?? dirname(configPath)));
  const libPaths = resolveLibPaths(config, dataBase);

  let vecStore = null, embedder = null;
  const vecDir = argOf("vec", process.env.ENTERPRISE_VEC);
  if (vecDir && existsSync(vecDir)) {
    try {
      vecStore = new LocalFileStore(vecDir, { dim: 512 }).load();
      embedder = await createEmbedder({
        backend: "transformers.js", offline: true,
        cacheDir: argOf("cache-dir", process.env.ENTERPRISE_CACHE),
        remoteHost: process.env.HF_ENDPOINT,
      });
      console.log("enterprise: 向量路已启用");
    } catch (error) {
      console.log("enterprise: 向量路未启用（" + error.message + "），纯词面检索照常");
    }
  }

  const audit = new AuditLog(join(dataBase, "audit", "audit.jsonl"));
  const handler = createEnterpriseHandler({ config, dataBase, audit, vecStore, embedder });
  const server = createServer(handler);
  server.listen(port, "127.0.0.1", () => {
    console.log(`enterprise: http://127.0.0.1:${port} | libs: ${Object.keys(libPaths).join(", ") || "无"} | vector: ${vecStore ? "on" : "off"}`);
  });
}

const invokedAsCli = process.argv[1]
  && process.argv[1].replace(/\\/g, "/").endsWith("server/enterprise.mjs");
if (invokedAsCli) {
  startCli().catch(error => {
    console.error(error);
    process.exit(1);
  });
}
