/**
 * 会话归档经 MCP 调用。不安装可选依赖，也不访问网络。
 * 语料全部虚构。检索分数钉死发生日和 now，避免 mtime 略晚于 now 时
 * 时间先验在 1.0 与 1.25 之间闪烁（词面分大约 2.5 对 3.1）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { search } from "../engine/core.mjs";
import { callTool } from "../mcp/server.mjs";

const SERVER = fileURLToPath(new URL("../mcp/server.mjs", import.meta.url));
const DIRS = [];

function scratch() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "duiying-mcp-sess-"));
  DIRS.push(dir);
  return dir;
}
test.after(() => {
  for (const dir of DIRS) fs.rmSync(dir, { recursive: true, force: true });
});

test("版本号仍是 0.5.0-enterprise-preview，且未新增必要依赖", () => {
  const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(pkg.version, "0.5.0-enterprise-preview");
  assert.equal(pkg.dependencies, undefined);
  assert.deepEqual(pkg.optionalDependencies, { minisearch: "7.2.0" });
  const archiveSrc = fs.readFileSync(new URL("../engine/session-archive.mjs", import.meta.url), "utf8");
  const serverSrc = fs.readFileSync(new URL("../mcp/server.mjs", import.meta.url), "utf8");
  assert.equal(/fetch\s*\(|openai|chat\/completions|node:http/.test(archiveSrc), false);
  assert.equal(/fetch\s*\(|openai|chat\/completions/.test(serverSrc), false);
  assert.equal(serverSrc.includes("ingest("), true);
  const branch = serverSrc.slice(serverSrc.indexOf('name === "session_archive"'));
  assert.equal(branch.includes("ingest("), false);
});

test("MCP session_archive：追加、压缩、检索与视图可调用，且不代写摘要", async () => {
  const archive = scratch();
  const appended = await callTool("session_archive", {
    action: "append",
    archive_root: archive,
    session_id: "青岚演练",
    messages: [
      { role: "user", content: "旧原文：连接池上限是 20" },
      { role: "assistant", content: "先记下来，稍后压缩。" },
    ],
    meta: { agent: "部门助手" },
  });
  assert.equal(appended.isError, undefined);
  assert.match(appended.text, /已追加 2 条/);

  const missing = await callTool("session_archive", {
    action: "compress",
    archive_root: archive,
    session_id: "青岚演练",
    range: [{ role: "user", content: "旧原文：连接池上限是 20" }],
  });
  assert.equal(missing.isError, true);
  assert.match(missing.text, /summary 必填/);
  assert.equal(fs.readdirSync(archive).some(name => name.includes("archive")), false);

  const compressed = await callTool("session_archive", {
    action: "compress",
    archive_root: archive,
    session_id: "青岚演练",
    summary: "已记下连接池上限，细节进归档。",
    range: [
      { role: "user", content: "旧原文：连接池上限是 20" },
      { role: "assistant", content: "先记下来，稍后压缩。" },
    ],
  });
  assert.equal(compressed.isError, undefined);
  assert.match(compressed.text, /已压缩 2 条/);
  assert.match(compressed.text, /连接池上限/);

  const followed = await callTool("session_archive", {
    action: "append",
    archive_root: archive,
    session_id: "青岚演练",
    messages: [{ role: "user", content: "压缩之后才问部署窗口" }],
  });
  assert.equal(followed.isError, undefined);

  const view = await callTool("session_archive", {
    action: "view",
    archive_root: archive,
    session_id: "青岚演练",
  });
  assert.match(view.text, /摘要：已记下连接池上限/);
  assert.match(view.text, /部署窗口/);
  assert.equal(view.text.includes("旧原文"), false);

  const found = await callTool("session_archive", {
    action: "search",
    archive_root: archive,
    query: "连接池上限",
  });
  assert.match(found.text, /命中/);
  assert.match(found.text, /连接池上限/);

  const replay = await callTool("session_archive", {
    action: "read",
    archive_root: archive,
    session_id: "青岚演练",
  });
  assert.match(replay.text, /旧原文/);

  const listed = await callTool("session_archive", {
    action: "list",
    archive_root: archive,
  });
  assert.match(listed.text, /青岚演练/);

  const mdFiles = fs.readdirSync(archive).filter(name => name.endsWith(".md"));
  assert.deepEqual(mdFiles, []);
});

test("归档目录不存在时检索为空，不抛错", async () => {
  const missing = path.join(scratch(), "no-such-archive");
  assert.equal(fs.existsSync(missing), false);
  const found = await callTool("session_archive", {
    action: "search",
    archive_root: missing,
    query: "任何",
  });
  assert.equal(found.isError, undefined);
  assert.match(found.text, /没有命中的会话归档/);
  const listed = await callTool("session_archive", {
    action: "list",
    archive_root: missing,
  });
  assert.match(listed.text, /没有会话归档/);
  assert.equal(fs.existsSync(missing), false);
});

test("MCP tools/list 含 session_archive，stdio 可调用", () => {
  const archive = scratch();
  const mcp = spawnSync(process.execPath, [SERVER], {
    input: [
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } }),
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
      JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "session_archive",
          arguments: {
            action: "append",
            archive_root: archive,
            session_id: "stdio",
            messages: [{ role: "user", content: "虚构的码头值班记录" }],
          },
        },
      }),
      JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "session_archive",
          arguments: { action: "search", archive_root: archive, query: "码头值班" },
        },
      }),
    ].join("\n") + "\n",
    encoding: "utf8",
  });
  assert.equal(mcp.status, 0, mcp.stderr);
  const msgs = {};
  for (const line of mcp.stdout.trim().split("\n")) {
    const message = JSON.parse(line);
    msgs[message.id] = message;
  }
  assert.equal(msgs[1].result.serverInfo.name, "duiying-memory");
  assert.equal(msgs[1].result.serverInfo.version, "0.5.0-enterprise-preview");
  const names = msgs[2].result.tools.map(tool => tool.name);
  // 核心四件顺序固定；装了扩展件（extensions/compress）时只在后面追加。
  assert.deepEqual(names.slice(0, 4), ["memory_surface", "memory_doctor", "memory_ingest", "session_archive"]);
  assert.equal(names.every(n => ["memory_surface", "memory_doctor", "memory_ingest", "session_archive", "memory_compress"].includes(n)), true, "工具表出现未预期的名字：" + names.join(","));
  const ingest = msgs[2].result.tools.find(item => item.name === "memory_ingest");
  assert.match(ingest.description, /都不给，仍是只追加/);
  assert.match(ingest.description, /只给其中一个会拒绝，并且不改库/);
  assert.doesNotMatch(ingest.description, /缺这两个参数时行为仍是只追加/);
  assert.match(ingest.inputSchema.properties.correction.description, /只给这一个会拒绝，不改库/);
  assert.match(ingest.inputSchema.properties.replaces.description, /只给这一个会拒绝，不改库/);
  const tool = msgs[2].result.tools.find(item => item.name === "session_archive");
  assert.deepEqual(tool.inputSchema.properties.action.enum, [
    "append", "compress", "search", "view", "read", "list",
  ]);
  assert.match(msgs[3].result.content[0].text, /已追加 1 条/);
  assert.equal(msgs[3].result.isError, false);
  assert.match(msgs[4].result.content[0].text, /码头值班/);
});

test("词面检索钉死发生日和 now 时，同一分数重复出现", async () => {
  const dir = scratch();
  const note = path.join(dir, "部署.md");
  fs.writeFileSync(note, "# 部署\n\n部署方案写在青岚演练笔记里。\n");
  const mtime = new Date("2026-05-15T00:00:00Z");
  const nowMs = Date.parse("2026-06-01T00:00:00Z");
  fs.utimesSync(note, mtime, mtime);
  fs.mkdirSync(path.join(dir, ".duiying", "sessions"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, ".duiying", "sessions", "s.jsonl"),
    JSON.stringify({ messages: [{ role: "user", content: "只在归档里的灯塔口令" }] }) + "\n",
  );
  const direct = search({
    roots: [dir], keywords: ["部署方案"], queryText: "部署方案", nowMs, index: false,
  });
  const hooks = { nowMs };
  const first = await callTool("memory_surface", {
    query: "部署方案", root: [dir], index: false,
  }, hooks);
  const second = await callTool("memory_surface", {
    query: "部署方案", root: [dir], index: false,
  }, hooks);
  assert.equal(direct.results.length, 1);
  assert.equal(first.text, second.text);
  assert.match(first.text, new RegExp(`相关度 ${direct.results[0].score}`));
  assert.match(first.text, /部署\.md/);
  const hidden = await callTool("memory_surface", {
    query: "灯塔口令", root: [dir], index: false,
  }, hooks);
  assert.match(hidden.text, /没有命中的记忆/);
});

// ---- 改错与删除按人的说法走：工具说明、结果文本、报错。语料虚构 ----

function seeded() {
  const root = scratch();
  const oldRel = "ingest/zcode/2026-10-18-旧结论.md";
  const oldFile = path.join(root, oldRel);
  fs.mkdirSync(path.dirname(oldFile), { recursive: true });
  fs.writeFileSync(
    oldFile,
    "---\nchannel: zcode\ndate: 2026-10-18\n---\n\n# 缓存选型定为 Redis\n\n早期按 Redis 准备。\n",
    "utf8",
  );
  return { root, oldRel, oldFile };
}

test("「写错了，改成……」：正确内容记下，写错的那条不再被提起、文件留着", async () => {
  const { root, oldRel, oldFile } = seeded();
  const r = await callTool("memory_ingest", {
    root: [root], channel: "zcode", summary: "缓存选型改为 SQLite",
    content: "人类确认：是 SQLite，不是 Redis。",
    correction: true, replaces: oldRel,
  });
  assert.equal(r.isError, undefined, r.text);
  assert.match(r.text, /不再被提起/);
  assert.match(r.text, /留着/);
  assert.equal(fs.existsSync(oldFile), true, "人没说删，旧文件保留");
  assert.match(fs.readFileSync(oldFile, "utf8"), /suppress: true/);
  const found = await callTool("memory_surface", { query: "Redis", root: [root] });
  assert.equal(found.text.includes(oldRel), false, "写错的那条不再出现");
  assert.match(found.text, /SQLite/);
});

test("「改成……，旧的删掉」：正确内容记下，写错的那条被删除", async () => {
  const { root, oldRel, oldFile } = seeded();
  const r = await callTool("memory_ingest", {
    root: [root], channel: "zcode", summary: "缓存选型改为 SQLite",
    content: "人类确认：是 SQLite，不是 Redis。",
    correction: true, replaces: oldRel, purge: true,
  });
  assert.equal(r.isError, undefined, r.text);
  assert.match(r.text, /已删除/);
  assert.equal(fs.existsSync(oldFile), false, "人明确说删，旧文件物理删除");
  assert.match((await callTool("memory_surface", { query: "SQLite", root: [root] })).text, /SQLite/);
});

test("「把这条删掉」：不必再写正确内容，直接删除，也不留下假笔记", async () => {
  const { root, oldRel, oldFile } = seeded();
  const r = await callTool("memory_ingest", { root: [root], removal: true, replaces: oldRel, purge: true });
  assert.equal(r.isError, undefined, r.text);
  assert.match(r.text, /已删除/);
  assert.equal(fs.existsSync(oldFile), false);
  assert.deepEqual(fs.readdirSync(path.dirname(oldFile)), [], "没有新写任何笔记");
});

test("「先别删，留着」：只撤出检索面，文件保留", async () => {
  const { root, oldRel, oldFile } = seeded();
  const r = await callTool("memory_ingest", { root: [root], removal: true, replaces: oldRel });
  assert.equal(r.isError, undefined, r.text);
  assert.match(r.text, /不再被提起/);
  assert.match(r.text, /留着/);
  assert.equal(fs.existsSync(oldFile), true);
  assert.match(fs.readFileSync(oldFile, "utf8"), /早期按 Redis 准备/);
  assert.equal((await callTool("memory_surface", { query: "Redis", root: [root] })).text.includes(oldRel), false);
});

test("memory_ingest 的说明按人的说法写：不必会参数名，目标从检索结果取，拿不准就停手", () => {
  const mcp = spawnSync(process.execPath, [SERVER], {
    input: [
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } }),
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    ].join("\n") + "\n",
    encoding: "utf8",
  });
  assert.equal(mcp.status, 0, mcp.stderr);
  const tool = mcp.stdout.trim().split("\n").map(l => JSON.parse(l)).find(m => m.id === 2)
    .result.tools.find(t => t.name === "memory_ingest");
  const d = tool.description;
  const p = tool.inputSchema.properties;
  // 只删或只撤时不带摘要和来源：schema 不再把它们列为必填，由引擎按意图校验
  assert.equal((tool.inputSchema.required || []).includes("summary"), false);
  assert.equal((tool.inputSchema.required || []).includes("channel"), false);
  assert.match(d, /写错了/);
  assert.match(d, /删掉/);
  assert.match(d, /先别删/);
  assert.match(d, /memory_surface/, "要写明目标路径从检索结果里取");
  assert.match(d, /停手|不猜|不要猜/);
  assert.match(d, /都不给，仍是只追加/);
  assert.match(d, /只给其中一个会拒绝，并且不改库/);
  assert.equal(p.removal.type, "boolean");
  // purge 不是人必须学会的口令
  assert.doesNotMatch(`${d}${p.purge.description}`, /必须[^。；;]*purge/);
  assert.doesNotMatch(`${d}${p.purge.description}${p.removal.description}`, /必须会|学会了才能/);
});

test("报错说人话：先说库怎么样，参数名只作细节；缺一不改库", async () => {
  const { root, oldRel, oldFile } = seeded();
  const before = fs.readFileSync(oldFile, "utf8");
  const cases = [
    [{ root: [root], channel: "zcode", summary: "新结论", content: "x", replaces: oldRel }, /什么也没/],
    [{ root: [root], channel: "zcode", summary: "新结论", content: "x", correction: true }, /什么也没/],
    [{ root: [root], removal: true }, /什么也没/],
    [{ root: [root], removal: true, replaces: "../outside.md", purge: true }, /什么也没/],
    [{ root: [root], removal: true, replaces: "ingest/zcode/没有这篇.md", purge: true }, /没找到|不存在/],
    [{ root: [root], channel: "zcode", summary: "新结论", content: "x", correction: true, removal: true, replaces: oldRel }, /什么也没/],
  ];
  for (const [args, expected] of cases) {
    const r = await callTool("memory_ingest", args);
    assert.equal(r.isError, true, JSON.stringify(args));
    assert.match(r.text, expected, r.text);
    assert.equal(r.text.startsWith("✗"), false, "报错文本不带命令行符号");
  }
  assert.equal(fs.readFileSync(oldFile, "utf8"), before, "旧条目没动");
  assert.deepEqual(fs.readdirSync(path.dirname(oldFile)), [path.basename(oldFile)], "没新写任何东西");
});

test("说明与代码一致：给人看的说明不出现内部参数名，接入方文档写了只删这条路", () => {
  const read = rel => fs.readFileSync(new URL(`../${rel}`, import.meta.url), "utf8");
  const inner = /`?(correction|removal|replaces|purge)`?\s*[:：]?\s*true/;
  // 使用说明：普通人读的，只讲怎么说、会发生什么
  const usage = read("docs/使用说明.md");
  for (const said of [/这条写错了，改成/, /旧的删掉/, /把这条删掉/, /先别删，留着/]) assert.match(usage, said);
  assert.doesNotMatch(usage, inner, "使用说明不该让人记参数名");
  assert.match(usage, /不会猜着/);
  // 边界说明：承诺要写准——只有人明确要求的那一次才动笔记
  const bounds = read("docs/边界说明.md");
  assert.match(bounds, /把这条删掉/);
  assert.doesNotMatch(bounds, inner, "边界说明不该让人记参数名");
  assert.match(bounds, /模型自己觉得某条可能错了也不算/);
  // 接入契约、操作手册：参数留给接入方，但不能再把 purge 写成口令
  for (const rel of ["docs/接入契约.md", "docs/操作手册.md"]) {
    const doc = read(rel);
    assert.match(doc, /removal/, `${rel} 要写只删这条路`);
    assert.doesNotMatch(doc, /必须[^。\n]*`purge: true`[^。\n]*(才能|才可)[^。\n]*删/, `${rel}：purge 不是口令`);
  }
  const contract = read("docs/接入契约.md");
  assert.doesNotMatch(contract, /\| `summary`（必填）|\| `channel`（必填）/, "接入契约：只删时不带摘要和来源");
  assert.match(contract, /先别删，留着/);
  // 变更记在未发布节
  const log = read("CHANGELOG.md");
  assert.match(log.slice(0, log.indexOf("## [0.5.0-enterprise-preview]")), /只删|removal/);
});

test("多个库时：检索结果给出可直接使用的相对路径和所在的库，照着取就能处理另一个库里的那一条", async () => {
  const a = scratch();
  const b = scratch();
  const rel = "ingest/zcode/2026-10-18-部署端口.md";
  for (const dir of [a, b]) {
    fs.mkdirSync(path.join(dir, "ingest", "zcode"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, rel),
      `---\nchannel: zcode\ndate: 2026-10-18\n---\n\n# 部署端口定为 8000\n\n早期记录端口 8000，库 ${path.basename(dir)}。\n`,
      "utf8",
    );
  }
  const found = await callTool("memory_surface", { query: "部署端口", root: [a, b] });
  const lines = found.text.split("\n");
  const hitRows = lines.map((l, i) => ({ l, i })).filter(x => x.l.includes("部署端口定为 8000"));
  assert.equal(hitRows.length, 2, "两个库各一条");
  const fwd = dir => dir.split(path.sep).join("/");
  // 每条给的路径是库内的相对路径，不是库目录拼出来的绝对路径；紧跟着的一行写它在哪个库
  for (const { l, i } of hitRows) {
    assert.match(l, new RegExp(`—— ${rel.replace(/[.]/g, "\\.")} \\(相关度`));
    assert.equal(l.includes(a) || l.includes(b), false, "条目行里不该出现库目录");
    assert.ok([`  库: ${fwd(a)}`, `  库: ${fwd(b)}`].includes(lines[i + 1]), `库行：${lines[i + 1]}`);
  }
  assert.deepEqual(hitRows.map(x => lines[x.i + 1]).sort(), [`  库: ${fwd(a)}`, `  库: ${fwd(b)}`].sort());

  // 模型照着取：路径当 replaces，那一行的库当 root——处理乙库那条，甲库同名的那条不动
  const target = hitRows.find(x => lines[x.i + 1] === `  库: ${fwd(b)}`);
  const located = target.l.match(/—— (\S+) \(相关度/)[1];
  const library = lines[target.i + 1].replace("  库: ", "");
  const r = await callTool("memory_ingest", { root: [library], removal: true, replaces: located, purge: true });
  assert.equal(r.isError, undefined, r.text);
  assert.equal(fs.existsSync(path.join(b, rel)), false, "乙库那条被删除");
  assert.ok(fs.existsSync(path.join(a, rel)), "甲库同名的另一条没动");
});
