import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { search } from "../engine/core.mjs";
import { INDEX_DIR_NAME, SKIP_DIRS } from "../engine/scan.mjs";
import {
  sessionFileId,
  appendSession,
  readSession,
  listSessions,
  searchArchive,
  compressSession,
  sessionView,
  defaultArchiveRoot,
  dispatchSession,
  ARCHIVE_DIR,
} from "../engine/session-archive.mjs";

const DIRS = [];
function scratch() {
  const dir = mkdtempSync(join(tmpdir(), "duiying-sess-"));
  DIRS.push(dir);
  return dir;
}
test.after(() => {
  for (const d of DIRS) rmSync(d, { recursive: true, force: true });
});

test("sessionFileId: 中文保留、非法字符替换、空值兜底", () => {
  assert.equal(sessionFileId("会议-部署"), "会议-部署");
  assert.equal(sessionFileId("a/b\\c:d"), "a-b-c-d");
  assert.equal(sessionFileId(""), "unnamed");
});

test("appendSession→readSession 往返一致", () => {
  const root = scratch();
  const msgs = [
    { role: "user", content: "服务器宕机了怎么办" },
    { role: "assistant", content: "先查监控告警，再看连接池。" },
  ];
  appendSession({ archiveRoot: root, sessionId: "s1", messages: msgs, meta: { agent: "部门助手" } });
  const events = readSession(root, "s1");
  assert.equal(events.length, 1);
  assert.equal(events[0].sessionId, "s1");
  assert.equal(events[0].agent, "部门助手");
  assert.deepEqual(events[0].messages, msgs);
});

test("appendSession: 多次追加是 append-only（不覆盖旧行）", () => {
  const root = scratch();
  appendSession({ archiveRoot: root, sessionId: "s2", messages: [{ role: "user", content: "第一条" }] });
  appendSession({ archiveRoot: root, sessionId: "s2", messages: [{ role: "user", content: "第二条" }] });
  const events = readSession(root, "s2");
  assert.equal(events.length, 2);
});

test("searchArchive: 在归档消息里全文命中", () => {
  const root = scratch();
  appendSession({
    archiveRoot: root, sessionId: "s3",
    messages: [{ role: "user", content: "出差住宿标准是多少" }],
  });
  const hits = searchArchive(root, "住宿标准");
  assert.equal(hits.length, 1);
  assert.match(hits[0].content, /住宿标准/);
  assert.equal(searchArchive(root, "查无此词").length, 0);
});

test("searchArchive: 空查询返回空、limit 生效", () => {
  const root = scratch();
  for (let i = 0; i < 5; i++) {
    appendSession({
      archiveRoot: root, sessionId: `s-${i}`,
      messages: [{ role: "user", content: `预算内容${i}` }],
    });
  }
  assert.equal(searchArchive(root, "").length, 0);
  assert.ok(searchArchive(root, "预算", { limit: 2 }).length <= 2);
});

test("必填校验: 缺 archiveRoot / sessionId / 空 messages 抛可读错误", () => {
  const root = scratch();
  assert.throws(() => appendSession({ sessionId: "s", messages: [{ role: "user", content: "x" }] }), /archiveRoot/);
  assert.throws(() => appendSession({ archiveRoot: root, messages: [{ role: "user", content: "x" }] }), /sessionId/);
  assert.throws(() => appendSession({ archiveRoot: root, sessionId: "s", messages: [] }), /messages 必须是非空数组/);
});

test("listSessions: 列出所有归档会话文件", () => {
  const root = scratch();
  appendSession({ archiveRoot: root, sessionId: "a", messages: [{ role: "user", content: "1" }] });
  appendSession({ archiveRoot: root, sessionId: "b", messages: [{ role: "user", content: "2" }] });
  const files = listSessions(root);
  assert.equal(files.length, 2);
  assert.ok(files.every(f => f.file.endsWith(".jsonl")));
});

test("compressSession: 原文归档到 -archive 文件，摘要事件成为会话头部", () => {
  const root = scratch();
  const range = [
    { role: "user", content: "讨论了部署方案" },
    { role: "assistant", content: "方案确定，用 Docker。" },
  ];
  const r = compressSession({
    archiveRoot: root, sessionId: "work-1",
    summary: "已确定部署方案：Docker。后续按此执行。",
    range, meta: { by: "部门助手" },
  });
  assert.equal(r.ok, true);
  assert.equal(r.archivedCount, 2);
  const archiveEvents = readSession(root, "work-1-archive");
  assert.equal(archiveEvents.length, 1);
  assert.equal(archiveEvents[0].kind, "compressed-original");
  assert.deepEqual(archiveEvents[0].messages, range);
  const view = sessionView(root, "work-1");
  assert.match(view.summary, /Docker/);
  assert.equal(view.messages.length, 0, "被压缩的消息不再出现在有效视图");
});

test("compressSession: 压缩掉的原文仍可通过全文搜索找回（searchArchive 覆盖 -archive 文件）", () => {
  const root = scratch();
  compressSession({
    archiveRoot: root, sessionId: "work-2",
    summary: "确定数据库方案。",
    range: [{ role: "user", content: "连接池耗尽导致服务中断" }],
  });
  const hits = searchArchive(root, "连接池");
  assert.equal(hits.length, 1);
  assert.match(hits[0].content, /连接池/);
});

test("compressSession: 先有消息再压缩时，有效视图只留摘要之后的新消息", () => {
  const root = scratch();
  appendSession({
    archiveRoot: root, sessionId: "work-3",
    messages: [
      { role: "user", content: "旧原文：连接池上限是 20" },
      { role: "assistant", content: "先记下来，稍后压缩。" },
    ],
  });
  compressSession({
    archiveRoot: root, sessionId: "work-3",
    summary: "已记下连接池上限，细节进归档。",
    range: [
      { role: "user", content: "旧原文：连接池上限是 20" },
      { role: "assistant", content: "先记下来，稍后压缩。" },
    ],
  });
  appendSession({
    archiveRoot: root, sessionId: "work-3",
    messages: [{ role: "user", content: "压缩之后才问部署窗口" }],
  });
  const view = sessionView(root, "work-3");
  assert.match(view.summary, /连接池上限/);
  assert.equal(view.messages.length, 1);
  assert.match(view.messages[0].content, /部署窗口/);
  assert.equal(view.messages.some(m => String(m.content).includes("旧原文")), false);
  const raw = readSession(root, "work-3");
  assert.equal(raw.some(ev => (ev.messages ?? []).some(m => String(m.content).includes("旧原文"))), true);
  const hits = searchArchive(root, "连接池上限");
  assert.ok(hits.length >= 1);
  assert.match(hits[0].content, /连接池上限/);
});

test("session id 里的路径分隔符不会写出归档目录", () => {
  // 这条要比对「归档目录之外有没有多出东西」，父目录必须本用例独占。
  // 以前拿系统临时目录直接当父目录比对：别的测试文件并行建目录，快照就对不上，
  // 报成这条失败（主干上 4 次里挂 3 次，CI 偶发）。2026-12-07 修。
  const parent = mkdtempSync(join(tmpdir(), "duiying-escape-"));
  DIRS.push(parent);
  const root = join(parent, "archive");
  mkdirSync(root);
  const before = readdirSync(parent).sort();
  appendSession({
    archiveRoot: root,
    sessionId: "../../etc/passwd",
    messages: [{ role: "user", content: "虚构内容留在归档目录内" }],
  });
  assert.deepEqual(readdirSync(parent).sort(), before, "父目录不该多出任何东西");
  const files = listSessions(root);
  assert.equal(files.length, 1);
  assert.equal(files[0].sessionId.includes(".."), false);
  assert.match(readFileSync(join(root, files[0].file), "utf8"), /虚构内容留在归档目录内/);
});

test("归档落在 .duiying/sessions，不进 Markdown 检索", () => {
  const root = scratch();
  assert.equal(ARCHIVE_DIR, INDEX_DIR_NAME);
  assert.equal(SKIP_DIRS.has(INDEX_DIR_NAME), true);
  const archive = defaultArchiveRoot(root);
  assert.equal(archive, join(root, INDEX_DIR_NAME, "sessions"));
  appendSession({
    archiveRoot: archive,
    sessionId: "s",
    messages: [{ role: "user", content: "只在归档里的灯塔口令" }],
  });
  mkdirSync(archive, { recursive: true });
  const decoy = join(archive, "诱饵.md");
  writeFileSync(decoy, "# 诱饵\n\n只在归档里的灯塔口令\n");
  const note = join(root, "部署.md");
  writeFileSync(note, "# 部署\n\n部署方案写在青岚演练笔记里。\n");
  // 发生日钉在检索 now 之前的 17 天。mtime 若略晚于 now，时间先验会从 1.25 掉到 1.0。
  const mtime = new Date("2026-05-15T00:00:00Z");
  const nowMs = Date.parse("2026-06-01T00:00:00Z");
  utimesSync(note, mtime, mtime);
  utimesSync(decoy, mtime, mtime);
  const hidden = search({ roots: [root], keywords: ["灯塔口令"], nowMs, index: false });
  assert.equal(hidden.results.length, 0);
  const shown = search({ roots: [root], keywords: ["部署方案"], nowMs, index: false });
  const again = search({ roots: [root], keywords: ["部署方案"], nowMs, index: false });
  assert.equal(shown.results.length, 1);
  assert.equal(shown.results[0].path, "部署.md");
  assert.equal(again.results[0].score, shown.results[0].score);
  assert.equal(existsSync(join(archive, "s.jsonl")), true);
});

test("dispatchSession 缺归档目录时直接拒绝，不扫当前目录", () => {
  assert.throws(() => dispatchSession("search", { query: "部署" }), /archiveRoot/);
  assert.throws(() => dispatchSession("nope", { archiveRoot: scratch() }), /action/);
});
