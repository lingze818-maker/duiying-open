/**
 * 企业检索服务上的会话归档。页面不增加归档入口。
 * 语料虚构。词面分数钉死发生日和 now，避免 mtime 略晚于 now 时 2.5 / 3.1 闪烁。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { search } from "../engine/core.mjs";
import { AuditLog } from "../engine/audit.mjs";
import { createEnterpriseHandler } from "../server/enterprise.mjs";

const DIRS = [];
const SERVERS = [];

function scratch() {
  const dir = mkdtempSync(join(tmpdir(), "duiying-ent-"));
  DIRS.push(dir);
  return dir;
}

function configFor(root) {
  return {
    libs: {
      common: { path: join(root, "common"), readers: ["*"], writers: ["admin"] },
      finance: { path: join(root, "finance"), readers: ["group:finance"], writers: ["group:finance-lead"] },
    },
    users: {
      zhang: { groups: ["finance"], libs: ["common", "finance"] },
      li: { groups: [], libs: ["common"] },
      lead: { groups: ["finance", "finance-lead"], libs: ["common", "finance"] },
      admin: { groups: ["admin"], libs: ["*"] },
    },
  };
}

function request(port, { method = "GET", path = "/", body, user } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: "127.0.0.1",
      port,
      method,
      path,
      headers: {
        ...(user ? { "x-enterprise-user": user } : {}),
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
    }, res => {
      const chunks = [];
      res.on("data", chunk => chunks.push(chunk));
      res.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        let json = null;
        try { json = JSON.parse(raw); } catch { /* html */ }
        resolve({ status: res.statusCode, raw, json });
      });
    });
    req.on("error", reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

async function listen(handler) {
  const server = http.createServer(handler);
  SERVERS.push(server);
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  return server.address().port;
}

test.after(async () => {
  await Promise.all(SERVERS.map(server => new Promise(resolve => server.close(resolve))));
  for (const dir of DIRS) rmSync(dir, { recursive: true, force: true });
});

test("企业服务：分库权限下可归档可检索，越权库不可见", async () => {
  const root = scratch();
  const auditPath = join(root, "audit", "audit.jsonl");
  const audit = new AuditLog(auditPath);
  const handler = createEnterpriseHandler({
    config: configFor(root),
    dataBase: root,
    audit,
  });
  const port = await listen(handler);
  const secret = "青岚码头的预算口令是虚构的灯塔";
  const financeArchive = join(root, "finance", ".duiying", "sessions");

  const empty = await request(port, {
    method: "POST",
    path: "/api/session",
    user: "lead",
    body: { action: "search", lib: "finance", query: "灯塔" },
  });
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.json.hits, []);
  assert.equal(existsSync(financeArchive), false);

  const denied = await request(port, {
    method: "POST",
    path: "/api/session",
    user: "zhang",
    body: {
      action: "append",
      lib: "finance",
      sessionId: "演练",
      messages: [{ role: "user", content: "不该写入的财务口令" }],
    },
  });
  assert.equal(denied.status, 403);
  assert.equal(denied.json.error, "无写权限");
  assert.equal(existsSync(financeArchive), false);

  const outsider = await request(port, {
    method: "POST",
    path: "/api/session",
    user: "li",
    body: { action: "search", lib: "finance", query: "灯塔" },
  });
  assert.equal(outsider.status, 403);
  assert.equal(outsider.json.error, "无授权库");

  const appended = await request(port, {
    method: "POST",
    path: "/api/session",
    user: "lead",
    body: {
      action: "append",
      lib: "finance",
      sessionId: "演练",
      messages: [
        { role: "user", content: secret },
        { role: "assistant", content: "先记下来，稍后压缩。" },
      ],
    },
  });
  assert.equal(appended.status, 200);
  assert.equal(appended.json.ok, true);
  assert.equal(appended.json.appended, 2);
  assert.equal(appended.json.lib, "finance");
  assert.equal(appended.raw.includes(root), false);
  assert.equal(readFileSync(auditPath, "utf8").includes("预算口令"), false);
  assert.equal(readFileSync(auditPath, "utf8").includes("不该写入的财务口令"), false);

  const noSummary = await request(port, {
    method: "POST",
    path: "/api/session",
    user: "lead",
    body: {
      action: "compress",
      lib: "finance",
      sessionId: "演练",
      range: [{ role: "user", content: secret }],
    },
  });
  assert.equal(noSummary.status, 400);
  assert.match(noSummary.json.error, /summary 必填/);

  const compressed = await request(port, {
    method: "POST",
    path: "/api/session",
    user: "lead",
    body: {
      action: "compress",
      lib: "finance",
      sessionId: "演练",
      summary: "已把码头约定放进归档。",
      range: [
        { role: "user", content: secret },
        { role: "assistant", content: "先记下来，稍后压缩。" },
      ],
    },
  });
  assert.equal(compressed.status, 200);
  assert.equal(compressed.json.archivedCount, 2);
  assert.match(compressed.json.summary, /码头约定/);

  await request(port, {
    method: "POST",
    path: "/api/session",
    user: "lead",
    body: {
      action: "append",
      lib: "finance",
      sessionId: "演练",
      messages: [{ role: "user", content: "压缩之后才问部署窗口" }],
    },
  });
  const view = await request(port, {
    method: "POST",
    path: "/api/session",
    user: "zhang",
    body: { action: "view", lib: "finance", sessionId: "演练" },
  });
  assert.equal(view.status, 200);
  assert.match(view.json.summary, /码头约定/);
  assert.equal(view.json.messages.length, 1);
  assert.match(view.json.messages[0].content, /部署窗口/);
  assert.equal(JSON.stringify(view.json.messages).includes("预算口令"), false);

  const hidden = await request(port, {
    method: "POST",
    path: "/api/session",
    user: "li",
    body: { action: "search", query: "灯塔" },
  });
  assert.equal(hidden.status, 200);
  assert.deepEqual(hidden.json.hits, []);
  assert.equal(hidden.raw.includes("预算口令"), false);

  const seen = await request(port, {
    method: "POST",
    path: "/api/session",
    user: "zhang",
    body: { action: "search", query: "灯塔" },
  });
  assert.equal(seen.status, 200);
  // 原文仍在主会话 JSONL，压缩副本在 -archive。两处都命中，且都只来自财务库。
  assert.equal(seen.json.hits.length, 2);
  assert.equal(seen.json.hits.every(hit => hit.lib === "finance"), true);
  assert.match(seen.json.hits[0].content, /灯塔/);

  const stranger = await request(port, {
    method: "POST",
    path: "/api/session",
    body: { action: "search", query: "灯塔" },
  });
  assert.deepEqual(stranger.json.hits, []);

  const adminFinance = await request(port, {
    method: "POST",
    path: "/api/session",
    user: "admin",
    body: {
      action: "append",
      lib: "finance",
      sessionId: "演练",
      messages: [{ role: "user", content: "管理员也不能写财务库" }],
    },
  });
  assert.equal(adminFinance.status, 403);

  const adminCommon = await request(port, {
    method: "POST",
    path: "/api/session",
    user: "admin",
    body: {
      action: "append",
      lib: "common",
      sessionId: "公共",
      messages: [{ role: "user", content: "公共库只有演练口号" }],
    },
  });
  assert.equal(adminCommon.status, 200);
  const commonHit = await request(port, {
    method: "POST",
    path: "/api/session",
    user: "li",
    body: { action: "search", query: "演练口号" },
  });
  assert.equal(commonHit.json.hits.length, 1);
  assert.equal(commonHit.json.hits[0].lib, "common");

  const memory = await request(port, {
    method: "GET",
    path: "/api/search?q=" + encodeURIComponent("预算口令") + "&user=zhang",
  });
  assert.equal(memory.status, 200);
  assert.deepEqual(memory.json.results, []);

  const auditText = readFileSync(auditPath, "utf8");
  assert.match(auditText, /session-search/);
  assert.match(auditText, /灯塔/);
  assert.equal(auditText.includes(secret), false);
  assert.equal(auditText.includes("不该写入的财务口令"), false);
  assert.equal(auditText.includes("先记下来，稍后压缩"), false);
});

test("企业检索页没有会话归档界面，缺归档目录时检索为空", async () => {
  const root = scratch();
  const handler = createEnterpriseHandler({
    config: configFor(root),
    dataBase: root,
    audit: new AuditLog(join(root, "audit", "audit.jsonl")),
  });
  const port = await listen(handler);
  const page = await request(port, { path: "/" });
  const file = readFileSync(new URL("../server/static/index.html", import.meta.url), "utf8");
  assert.equal(page.status, 200);
  assert.equal(page.raw, file);
  assert.match(page.raw, /单位记忆库/);
  assert.match(page.raw, /\/api\/search/);
  assert.equal(page.raw.includes("/api/session"), false);
  assert.equal(page.raw.includes("session_archive"), false);

  const health = await request(port, { path: "/api/health" });
  assert.equal(health.json.ok, true);
  assert.equal(health.json.sessionArchive, true);
  assert.equal(health.json.vector, false);

  const method = await request(port, { path: "/api/session" });
  assert.equal(method.status, 405);

  const missing = await request(port, {
    method: "POST",
    path: "/api/session",
    user: "li",
    body: { action: "list" },
  });
  assert.equal(missing.status, 200);
  assert.deepEqual(missing.json.sessions, []);
  assert.equal(existsSync(join(root, "common", ".duiying", "sessions")), false);
});

test("企业词面检索钉死发生日和 now 时与引擎分数一致", async () => {
  const root = scratch();
  const lib = join(root, "common");
  mkdirSync(lib, { recursive: true });
  const note = join(lib, "部署.md");
  writeFileSync(note, "# 部署\n\n部署方案写在青岚演练笔记里。\n");
  const mtime = new Date("2026-05-15T00:00:00Z");
  const nowMs = Date.parse("2026-06-01T00:00:00Z");
  utimesSync(note, mtime, mtime);
  const archive = join(lib, ".duiying", "sessions");
  mkdirSync(archive, { recursive: true });
  writeFileSync(
    join(archive, "s.jsonl"),
    JSON.stringify({ messages: [{ role: "user", content: "只在归档里的灯塔口令" }] }) + "\n",
  );
  const handler = createEnterpriseHandler({
    config: configFor(root),
    dataBase: root,
    audit: new AuditLog(join(root, "audit", "audit.jsonl")),
    nowMs,
  });
  const port = await listen(handler);
  const first = await request(port, { path: "/api/search?q=" + encodeURIComponent("部署方案") + "&user=li" });
  const second = await request(port, { path: "/api/search?q=" + encodeURIComponent("部署方案") + "&user=li" });
  const direct = search({
    roots: [lib],
    keywords: ["部署方案"],
    nowMs,
  });
  assert.equal(first.status, 200);
  assert.equal(first.json.results.length, 1);
  assert.equal(first.json.results[0].path, "部署.md");
  assert.equal(first.json.results[0].score, direct.results[0].score);
  assert.equal(second.json.results[0].score, first.json.results[0].score);
  const hidden = await request(port, { path: "/api/search?q=" + encodeURIComponent("灯塔口令") + "&user=li" });
  assert.deepEqual(hidden.json.results, []);
});
