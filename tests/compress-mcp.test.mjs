import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadExtensions, allTools, callTool } from "../mcp/server.mjs";

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "duiying-cmcp-"));
}

test("压缩扩展: 装了就有 memory_compress；核心四件仍在", async () => {
  const r = await loadExtensions();
  assert.equal(r.loaded, true, "本仓里有 extensions/compress，应能加载");
  assert.ok(r.names.includes("memory_compress"));
  const names = allTools().map(t => t.name);
  for (const n of ["memory_surface", "memory_doctor", "memory_ingest", "session_archive", "memory_compress"]) {
    assert.ok(names.includes(n), "缺工具：" + n);
  }
});

test("压缩扩展: 给 text 返回三层，约束层完整", async () => {
  const text = [
    "# 决定：别名卡只做定向加分；因为：进查询词会带出无关条目", "",
    "## 背景", "原来把别名当扩展词塞进查询，结果把无关条目带上来。", "",
    "## 决定", "检索词命中别名时只给目标条目定向加分。", "",
    "## 理由", "第一句是主理由。第二句是展开说明。第三句还有更多展开。", "",
    "## 影响面", "以后不许再改查询词拼接。", "",
    "## 什么时候用到", "- 改检索加分", "",
    "## 可逆性", "可逆：去掉加分逻辑即可恢复。", "",
  ].join("\n");
  const out = await callTool("memory_compress", { text });
  assert.equal(out.isError, false, out.text);
  assert.match(out.text, /检索键：决定：别名卡只做定向加分/);
  assert.match(out.text, /要点：/);
  assert.match(out.text, /以后不许再改查询词拼接/, "约束层要原样出现");
  assert.match(out.text, /约束层完整：是/);
  assert.match(out.text, /省掉了什么：理由/);
});

test("压缩扩展: 给了 path 就必须在 root 内，越界拒绝", async () => {
  const root = tmp();
  fs.writeFileSync(path.join(root, "a.md"), "# 决定：X；因为：Y\n\n## 背景\n内容。\n", "utf8");
  const ok = await callTool("memory_compress", { path: "a.md", root: [root] });
  assert.equal(ok.isError, false, ok.text);

  const bad = await callTool("memory_compress", { path: "../../etc/passwd", root: [root] });
  assert.equal(bad.isError, true);
  assert.match(bad.text, /越出了 root/);

  const noRoot = await callTool("memory_compress", { path: "a.md" });
  assert.equal(noRoot.isError, true);
  assert.match(noRoot.text, /就要给 root/);
});

test("压缩扩展: 没有输入时明确报错，不静默返回空", async () => {
  const out = await callTool("memory_compress", {});
  assert.equal(out.isError, true);
  assert.match(out.text, /至少给一个/);
});

test("压缩扩展: 不认识的名字仍按未知工具处理，不被扩展吞掉", async () => {
  await loadExtensions();
  const out = await callTool("no_such_tool", {});
  assert.equal(out.isError, true);
  assert.match(out.text, /未知工具/);
});
