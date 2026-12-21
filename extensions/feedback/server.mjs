import fs from "node:fs";
import path from "node:path";

import { createServer } from "node:http";
import { search } from "../../engine/core.mjs";
import { docs } from "./samples.mjs";
const files = new Map(
  ["index.html", "rank.mjs", "samples.mjs"].map((f) => [
    "/" + f,
    fs.readFileSync(new URL("./" + f, import.meta.url)),
  ]),
);
const root = fs.mkdtempSync(
  path.join((await import("node:os")).tmpdir(), "dy-sample-"),
);
const roots = docs.map((_, i) => {
  const d = path.join(root, String(i));
  fs.mkdirSync(d);
  return d;
});
docs.forEach((n, i) =>
  fs.writeFileSync(
    path.join(roots[i], "DY-100" + i + ".md"),
    "# " + n + "\n物料 DY-100" + i + " 目录编码 SKU" + i + " 单品编号 REF" + i,
    { flag: "w" },
  ),
);
function lookup(q) {
  const terms = q.match(/m\d+(?:x\d+)?|\d+|[a-z]+|[^a-z0-9]+/g) || [];
  if (!terms.length) return [];
  const hits = search({
    roots,
    keywords: terms.map((t) => t.replace("x", "×").replace(/^m/, "M")),
    limit: 20,
    useLinks: false,
  }).results;
  return hits
    .sort((a, b) => b.score - a.score || a.path.localeCompare(b.path))
    .flatMap((h) => {
      const i = docs.findIndex((_, k) => h.path === "DY-100" + k + ".md");
      return i < 0 ? [] : [{ i, raw: h.score }];
    });
}
process.on("exit", () => fs.rmSync(root, { recursive: true, force: true }));
createServer((req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (req.headers.host !== "127.0.0.1:41862") {
    res.writeHead(403);
    return res.end();
  }
  const u = new URL("http://127.0.0.1" + req.url);
  const route = u.pathname === "/" ? "/index.html" : u.pathname;
  if (files.has(route)) {
    res.setHeader(
      "Content-Type",
      route.endsWith(".html")
        ? "text/html;charset=utf-8"
        : "text/javascript;charset=utf-8",
    );
    return res.end(files.get(route));
  }
  if (u.pathname === "/search") {
    try {
      res.setHeader("Content-Type", "application/json");
      return res.end(
        JSON.stringify(lookup((u.searchParams.get("q") || "").slice(0, 120))),
      );
    } catch {
      res.writeHead(500);
      return res.end();
    }
  }
  res.writeHead(404);
  res.end();
}).listen(41862, "127.0.0.1", () => console.log("http://127.0.0.1:41862"));
