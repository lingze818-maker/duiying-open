// 网页端采纳压缩结果的纯函数执行夹具。
//
// 用法：node web_adoption_harness.js < 用例 JSON   →   结果 JSON（stdout）
//
// 前端是单文件、没有构建与测试框架。app.js 在最前面交出「压缩采纳 · 纯函数」一段
// （浏览器里走不到那个分支），这里直接加载仓内的那一份，不执行任何动态代码。
"use strict";

const api = require("../../static/app.js");

if (
  typeof api.planAdoption !== "function" ||
  typeof api.applyAdoption !== "function" ||
  typeof api.digestView !== "function" ||
  typeof api.compressionToAdopt !== "function"
) {
  process.stderr.write("app.js 没有交出「压缩采纳 · 纯函数」\n");
  process.exit(2);
}

let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  input += chunk;
});
process.stdin.on("end", () => {
  const cases = JSON.parse(input).cases;
  const results = cases.map((c) => {
    const local = c.local === undefined ? undefined : JSON.parse(JSON.stringify(c.local));
    if (c.call === "adoptable") {
      const next = api.compressionToAdopt(c.mode, c.meta, c.adoptedId === undefined ? false : c.adoptedId);
      return { name: c.name, next: next, sameResult: !!(next && c.meta && next.result === c.meta.dialog_compression) };
    }
    if (c.call === "view") {
      return { name: c.name, view: api.digestView(c.digest) };
    }
    const plan = api.planAdoption(local, c.result);
    if (c.call === "adopt") {
      const sameArray = local === api.applyAdoption(local, plan);
      return { name: c.name, plan: plan, sameArray: sameArray, local: local };
    }
    return { name: c.name, plan: plan };
  });
  process.stdout.write(JSON.stringify({ results: results }));
});
