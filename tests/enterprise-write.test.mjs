/**
 * 企业检索页上的改错与删除：页面 → /api/memory → engine/ingest.mjs。
 * 语料与改动全部虚构；不联网。
 *
 * 覆盖：检索不受影响、改错保留、改错并删、只删不给内容、先留着、
 * 权限与路径拒绝、缺意图拒绝、审计不记原文。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuditLog } from "../engine/audit.mjs";
import { createEnterpriseHandler } from "../server/enterprise.mjs";

const DIRS = [];
const SERVERS = [];

function scratch() {
  const dir = mkdtempSync(join(tmpdir(), "duiying-entw-"));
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

function seed(root, lib, rel, title, body) {
  const abs = join(root, lib, rel);
  mkdirSync(join(abs, ".."), { recursive: true });
  writeFileSync(abs, `---\nchannel: zcode\ndate: 2026-10-18\n---\n\n# ${title}\n\n${body}\n`, "utf8");
  return abs;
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

function setup() {
  const root = scratch();
  const auditPath = join(root, "audit", "audit.jsonl");
  const audit = new AuditLog(auditPath);
  const handler = createEnterpriseHandler({ config: configFor(root), dataBase: root, audit });
  return { root, auditPath, handler };
}

const memory = (port, user, body) => request(port, { method: "POST", path: "/api/memory", user, body });
const search = (port, user, q) => request(port, { path: "/api/search?q=" + encodeURIComponent(q) + "&user=" + user });

test("检索不受影响，结果带上库名（页面要用它交回写接口）", async () => {
  const { root, handler } = setup();
  seed(root, "common", "ingest/zcode/old.md", "缓存选型定为 Redis", "早期按 Redis 准备，端口 6379。");
  const port = await listen(handler);

  const r = await search(port, "li", "缓存选型");
  assert.equal(r.status, 200);
  assert.equal(r.json.results.length, 1);
  assert.equal(r.json.results[0].lib, "common");
  assert.equal(r.json.results[0].path, "ingest/zcode/old.md");
});

test("改错但没说删：正确内容可检索，旧文件还在，旧原文不再浮出", async () => {
  const { root, handler } = setup();
  const oldAbs = seed(root, "common", "ingest/zcode/old.md", "缓存选型定为 Redis", "早期按 Redis 准备。");
  const port = await listen(handler);

  const r = await memory(port, "admin", {
    lib: "common", intent: "correct", target: "ingest/zcode/old.md",
    content: "缓存选型确认是 SQLite，不是 Redis。",
  });
  assert.equal(r.status, 200, r.raw);
  assert.equal(r.json.purged, false);
  assert.match(r.json.message, /不再被提起/);

  assert.ok(existsSync(oldAbs), "人没说删，旧文件要留着");
  const md = readFileSync(oldAbs, "utf8");
  assert.match(md, /suppress: true/);
  assert.match(md, /no_index: true/);

  const stale = await search(port, "admin", "Redis");
  assert.equal(stale.json.results.some(x => x.path === "ingest/zcode/old.md"), false, "旧原文不该再浮出");
  const fresh = await search(port, "admin", "SQLite");
  assert.ok(fresh.json.results.some(x => x.title.includes("SQLite") || x.path.includes("enterprise")), "正确内容要能检索到");
});

test("改错并明确删除：旧文件被物理删除，正确内容可检索", async () => {
  const { root, handler } = setup();
  const oldAbs = seed(root, "common", "ingest/zcode/old.md", "部署端口定为 8000", "早期记录端口 8000。");
  const port = await listen(handler);

  const r = await memory(port, "admin", {
    lib: "common", intent: "correct", target: "ingest/zcode/old.md",
    content: "部署端口确认是 9000。", purge: true,
  });
  assert.equal(r.status, 200, r.raw);
  assert.equal(r.json.purged, true);
  assert.equal(existsSync(oldAbs), false, "明确说删才物理删除");
  const fresh = await search(port, "admin", "9000");
  assert.ok(fresh.json.results.some(x => x.title.includes("9000") || x.path.includes("enterprise")));
});

test("只删不给正确内容：旧文件被删，也不新写一篇假笔记", async () => {
  const { root, handler } = setup();
  const oldAbs = seed(root, "common", "ingest/zcode/old.md", "旧的临时交接", "这条是错的。");
  const port = await listen(handler);
  const before = readdirSync(join(root, "common"), { recursive: true }).length;

  const r = await memory(port, "admin", { lib: "common", intent: "remove", target: "ingest/zcode/old.md", purge: true });
  assert.equal(r.status, 200, r.raw);
  assert.match(r.json.message, /已删除/);
  assert.equal(existsSync(oldAbs), false);
  const after = readdirSync(join(root, "common"), { recursive: true }).length;
  assert.ok(after < before, "只该少文件，不该多出新笔记");
});

test("先留着：文件还在，检索不再浮出", async () => {
  const { root, handler } = setup();
  const oldAbs = seed(root, "common", "ingest/zcode/old.md", "过时的口径", "这条暂时别提起。");
  const port = await listen(handler);

  const r = await memory(port, "admin", { lib: "common", intent: "remove", target: "ingest/zcode/old.md" });
  assert.equal(r.status, 200, r.raw);
  assert.equal(r.json.purged, false);
  assert.match(r.json.message, /留着备查/);
  assert.ok(existsSync(oldAbs));
  assert.match(readFileSync(oldAbs, "utf8"), /suppress: true/);
  const s = await search(port, "admin", "过时的口径");
  assert.equal(s.json.results.some(x => x.path === "ingest/zcode/old.md"), false);
});

test("没有写权限、读不到这个库、缺意图、路径越界：一律拒绝且不改库", async () => {
  const { root, handler } = setup();
  const oldAbs = seed(root, "common", "ingest/zcode/old.md", "缓存选型定为 Redis", "早期按 Redis 准备。");
  const financeAbs = seed(root, "finance", "ingest/zcode/f.md", "财务口径", "虚构的财务条目。");
  const outside = join(root, "outside.md");
  writeFileSync(outside, "# 库外的篇目\n\n不该被动到。\n", "utf8");
  const port = await listen(handler);
  const digest = () => [
    readFileSync(oldAbs, "utf8"), readFileSync(financeAbs, "utf8"), readFileSync(outside, "utf8"),
    readdirSync(join(root, "common"), { recursive: true }).length,
    readdirSync(join(root, "finance"), { recursive: true }).length,
  ];

  const cases = [
    // li 能读 common，但 common 的 writers 只有 admin
    [{ user: "li", lib: "common", intent: "remove", target: "ingest/zcode/old.md", purge: true }, 403, /写权限/],
    // zhang 能读 finance，但写权限在 finance-lead
    [{ user: "zhang", lib: "finance", intent: "correct", target: "ingest/zcode/f.md", content: "新口径。" }, 403, /写权限/],
    // 匿名读不到 common 的写，也读不到 finance
    [{ user: undefined, lib: "common", intent: "remove", target: "ingest/zcode/old.md" }, 403, /权限/],
    // 缺意图：只是含混地提到
    [{ user: "admin", lib: "common", target: "ingest/zcode/old.md" }, 400, /没说清/],
    // 不认识的意图
    [{ user: "admin", lib: "common", intent: "delete", target: "ingest/zcode/old.md" }, 400, /不认识的意图/],
    // 缺目标
    [{ user: "admin", lib: "common", intent: "remove", purge: true }, 400, /哪一条/],
    // 路径越界
    [{ user: "admin", lib: "common", intent: "remove", target: "../outside.md", purge: true }, 400, /越出|相对路径|路径|不存在/],
  ];
  const before = digest();
  for (const [body, status, pattern] of cases) {
    const r = await memory(port, body.user, body);
    assert.equal(r.status, status, `${JSON.stringify(body)} → ${r.raw}`);
    assert.match(r.json.error, pattern, r.json.error);
  }
  assert.deepEqual(digest(), before, "拒绝时库与库外文件都不能动");
});

test("改错没给正确内容：拒绝，不改库", async () => {
  const { root, handler } = setup();
  const oldAbs = seed(root, "common", "ingest/zcode/old.md", "缓存选型定为 Redis", "早期按 Redis 准备。");
  const port = await listen(handler);
  const r = await memory(port, "admin", { lib: "common", intent: "correct", target: "ingest/zcode/old.md", content: "   " });
  assert.equal(r.status, 400);
  assert.match(r.json.error, /正确的内容/);
  assert.equal(readFileSync(oldAbs, "utf8").includes("suppress"), false);
});

test("审计记了这次改动，但不含命中原文或新写的内容", async () => {
  const { root, auditPath, handler } = setup();
  seed(root, "common", "ingest/zcode/old.md", "缓存选型定为 Redis", "早期按 Redis 准备。");
  const port = await listen(handler);
  await memory(port, "admin", {
    lib: "common", intent: "correct", target: "ingest/zcode/old.md",
    content: "确认是 SQLite，不是 Redis。",
  });
  const lines = readFileSync(auditPath, "utf8").trim().split("\n").map(l => JSON.parse(l));
  const hit = lines.find(x => x.action === "memory-correct");
  assert.ok(hit, "要有一次改错记录");
  assert.equal(hit.user, "admin");
  assert.equal(hit.lib, "common");
  const raw = readFileSync(auditPath, "utf8");
  assert.equal(raw.includes("早期按 Redis 准备"), false, "不记旧原文");
  assert.equal(raw.includes("SQLite"), false, "不记新写的内容");
});

test("页面：命中结果上就有改、删、留着三个入口，走 /api/memory", async () => {
  const { handler } = setup();
  const port = await listen(handler);
  const page = await request(port, { path: "/" });
  assert.equal(page.status, 200);
  assert.match(page.raw, /这条写错了，改成/);
  assert.match(page.raw, /把这条删掉/);
  assert.match(page.raw, /先别删，留着/);
  assert.match(page.raw, /\/api\/memory/);
  // 页面上给人看的文字不出现内部参数名（脚本里作为实现细节出现没关系，所以只看按钮与提示文案）
  const visible = page.raw.slice(page.raw.indexOf("<body"), page.raw.indexOf("<script"));
  assert.doesNotMatch(visible, /correction|removal|purge/);
});
