#!/usr/bin/env node
/**
 * extensions/dashboard/server.mjs — 只读能力现状页（扩展件，可选）
 *
 * 给测试期间的人看：每轮测试把证据包写进一个轮次目录，这里起一个**只读**本地页面，
 * 打开就是**最新一轮**。页面开着时大约每一秒再读一次，新一轮写进目录后自己换上，
 * 不必人手刷新。不写库、不回写跑批、不提供任何修改入口。
 *
 * 不装时：没人启动它，现有 MCP 工具与检索行为不变。
 *
 * 用法：
 *   node extensions/dashboard/server.mjs --rounds <轮次根目录> [--port 8777] [--host 127.0.0.1]
 *
 * 轮次目录约定见 engine/rounds.mjs 头部。
 */
import http from "node:http";
import { createHash } from "node:crypto";
import { buildView } from "./engine/rounds.mjs";

const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

const STATE_CLASS = s => {
  const t = String(s ?? "");
  if (/^完成/.test(t)) return "done";
  if (/^部分/.test(t)) return "part";
  return "miss";
};

const SOURCE_TEXT = {
  production: "生产结果（调用方标注）",
  baseline: "历史基线候选，不是本轮生产推荐",
  "": "来源未标明",
};

const f = n => (n == null ? "—" : String(n));
const pct = p => (p == null ? "" : `${p}%`);
const deltaText = d => {
  if (!d) return "—";
  const bits = [];
  if (d.hit) bits.push(`${d.hit > 0 ? "+" : ""}${d.hit}`);
  if (d.total) bits.push(`分母 ${d.total > 0 ? "+" : ""}${d.total}`);
  if (d.pct != null && d.pct !== 0) bits.push(`${d.pct > 0 ? "+" : ""}${d.pct} 个百分点`);
  return bits.length ? bits.join("，") : "无变化";
};

function frac(o) {
  if (!o) return "未提供";
  return `${o.hit}/${o.total}${o.pct != null ? `（${pct(o.pct)}）` : ""}`;
}

/** 这一页的内容指纹。开着的页面用它判断要不要换成最新一轮。 */
export function pageToken(view) {
  return createHash("sha256").update(JSON.stringify(view ?? null)).digest("hex").slice(0, 20);
}

/**
 * 已打开的页面自己跟最新一轮：只 GET `/`，轮次变了就重新载入。
 * 没有写请求。注释里的标记不会被当成指纹——正则要求后面是十六进制。
 */
function liveSnippet(token) {
  return `<!--round-token:${token}-->
<script>
(() => {
  const token = ${JSON.stringify(token)};
  async function look() {
    try {
      const res = await fetch("/", { cache: "no-store" });
      if (!res.ok) return;
      const html = await res.text();
      const found = new RegExp("<!--round-token:([0-9a-f]+)-->").exec(html);
      if (found && found[1] !== token) location.reload();
    } catch { /* 暂时读不到就留着这一页 */ }
  }
  setInterval(look, 1000);
})();
</script>`;
}

/** 单独一行。没有记录就写未测或未提供，不把商品编码的 Top1/Top5 填进来。 */
function memoryRecallLine(recall) {
  if (!recall || recall.status === "未测" || recall.status === "未提供" || !recall.text) {
    return `记忆可解释召回：${recall?.status === "未提供" ? "未提供" : "未测"}`;
  }
  return `记忆可解释召回：${recall.text}`;
}

/** 渲染整页。数据全部来自轮次产物，这里只排版。 */
export function renderPage(view) {
  const live = liveSnippet(pageToken(view));
  if (view?.error) {
    return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>对影 · 能力现状</title></head>
<body style="font-family:system-ui,sans-serif;padding:2rem">${live}<h1>对影 · 能力现状</h1>
<p>${esc(view.error)}</p><p>把证据包写进轮次目录后再打开本页。这一页开着也会自己换成新写进来的一轮。</p></body></html>`;
  }
  const { current, previous, diff, total } = view;
  const srcText = SOURCE_TEXT[current.source] ?? (current.source ? `来源：${esc(current.source)}` : SOURCE_TEXT[""]);
  const statusRows = current.statuses.length
    ? current.statuses.map(s => `<tr><td><b>${esc(s.code)}</b> ${esc(s.label)}</td>
        <td class="${STATE_CLASS(s.state)}">${esc(s.state)}</td><td>${esc(s.note)}</td></tr>`).join("")
    : `<tr><td colspan="3" class="muted">这一轮没有 00-README.md，四条状态未提供</td></tr>`;

  const r = current.regression;
  const regRows = r ? [
    r.code ? `<tr><td>编码</td><td>${frac(r.code.top1)}</td><td>${frac(r.code.top5)}</td><td>${diff?.code?.top1 ? deltaText(diff.code.top1) : "—"}</td><td>${diff?.code?.top5 ? deltaText(diff.code.top5) : "—"}</td></tr>` : "",
    r.same ? `<tr><td>同物</td><td>${frac(r.same.top1)}</td><td>${frac(r.same.top5)}</td><td>${diff?.same?.top1 ? deltaText(diff.same.top1) : "—"}</td><td>${diff?.same?.top5 ? deltaText(diff.same.top5) : "—"}</td></tr>` : "",
  ].filter(Boolean).join("") : `<tr><td colspan="5" class="muted">这一轮没有 D2-回归表.md，回归数字未提供</td></tr>`;

  const metricRows = current.metrics.length
    ? current.metrics.map(m => `<tr><td>${esc(m.id)}</td><td>${esc(m.group)}</td><td>${esc(m.name)}</td>
        <td>${esc(m.value)}</td><td>${esc(m.target)}</td>
        <td class="${/未达标/.test(m.status) ? "miss" : (/达标/.test(m.status) ? "done" : "muted")}">${esc(m.status)}</td><td class="muted">${esc(m.note)}</td></tr>`).join("")
    : `<tr><td colspan="7" class="muted">这一轮没有 metrics.md，14 条指标未提供</td></tr>`;

  const changeRows = diff?.statusChanges?.length
    ? diff.statusChanges.map(c => `<li>${esc(c.code)}：${esc(c.from)} → ${esc(c.to)}</li>`).join("")
    : `<li class="muted">四条状态与上一轮相同，或没有上一轮</li>`;
  const recallLine = memoryRecallLine(current.memoryRecall);

  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>对影 · 能力现状（${esc(current.id)}）</title>
<style>
:root{color-scheme:light dark;--bg:#fff;--fg:#1f2328;--muted:#5b6470;--line:#d8dbe0;--done:#1e6b3a;--part:#8a5a00;--miss:#b42b2b}
@media (prefers-color-scheme:dark){:root{--bg:#14171a;--fg:#e8eaed;--muted:#9aa4b2;--line:#333941;--done:#6fcf97;--part:#e0b050;--miss:#f08a8a}}
body{margin:0;padding:24px;background:var(--bg);color:var(--fg);font:14px/1.6 system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif}
h1{font-size:20px;margin:0 0 4px}h2{font-size:15px;margin:28px 0 8px}
.meta{color:var(--muted);font-size:12px}
.src{margin-top:8px;padding:8px 12px;border-left:3px solid var(--part);background:color-mix(in srgb,var(--part) 8%,transparent);border-radius:4px;font-size:13px}
table{border-collapse:collapse;width:100%;max-width:960px}
th,td{border-bottom:1px solid var(--line);padding:6px 8px;text-align:left;vertical-align:top}
th{font-weight:500;color:var(--muted);font-size:12px}
.done{color:var(--done);font-weight:500}.part{color:var(--part);font-weight:500}.miss{color:var(--miss);font-weight:500}
.muted{color:var(--muted)}
.note{max-width:960px;margin-top:8px;font-size:12px;color:var(--muted)}
.memory-recall{margin:10px 0 0;padding:8px 12px;border-left:3px solid var(--muted);max-width:960px}
footer{margin-top:32px;font-size:12px;color:var(--muted)}
</style></head>
<body>
${live}
<h1>对影 · 能力现状</h1>
<div class="meta">轮次 <b>${esc(current.id)}</b> · 生成于 ${esc(current.generatedAt || "未标注")} · 轮次目录共 ${total} 轮${previous ? `（上一轮 ${esc(previous.id)}）` : "（没有上一轮，所以不做对比）"}</div>
<div class="src">来源：${esc(srcText)}${current.sourceNote ? ` · ${esc(current.sourceNote)}` : ""}</div>

<h2>四条交付条件（沿用证据包原文，不改写）</h2>
<table><thead><tr><th>条件</th><th>状态</th><th>说明 / 缺口</th></tr></thead><tbody>${statusRows}</tbody></table>
<div class="note">「部分」与「缺」原样显示，不画成完成。D4 即使标完成，也只表示说明材料能出——<b>不代表 Wiki 管理人已经说明过</b>。</div>

<h2>回归表（商品侧：编码 / 同物的分子、分母，以及与上一轮的差）</h2>
<table><thead><tr><th>口径</th><th>Top1</th><th>Top5</th><th>Top1 较上轮</th><th>Top5 较上轮</th></tr></thead><tbody>${regRows}</tbody></table>
<p class="memory-recall">${esc(recallLine)}</p>
<div class="note">${r?.coverage ? `覆盖率 ${r.coverage.hit}/${r.coverage.total}${r.coverage.pct != null ? `（${r.coverage.pct}%）` : ""}。` : ""}${current.source === "baseline" ? "这批数字来自<b>历史基线候选</b>，不是本轮生产推荐，也不是当前线上召回率。" : ""}记忆可解释召回是上面单独的一行，不放进这张表，也不拿这张表的数字来填。</div>

<h2>14 条对影构件指标（算法见 metrics-report，缺数据保持缺数据）</h2>
<table><thead><tr><th>编号</th><th>组</th><th>指标</th><th>值</th><th>达标线</th><th>状态</th><th>说明</th></tr></thead><tbody>${metricRows}</tbody></table>

<h2>与上一轮相比</h2>
<ul>${changeRows}</ul>

<h2>口径说明</h2>
<div class="note">
① 商品编码的 Top1 / Top5 与「记忆可解释召回」是两套口径，不画在同一条线上；缺的那套标「未测 / 未提供」。<br>
② 决策记录里 <code>source: baseline</code> 的条目是历史基线，<b>不是采购裁定</b>；D3 只认采购裁定。<br>
③ 生产工作流 ID 或生产版本缺失、为空、或写「待提供 / N/A / 暂无」时，按证据包的缺口显示，不补看起来像生产版本的值。
</div>

<footer>本页只读：不改记忆库、不改审核状态、不改裁定、不回写跑批。四条完成条件缺一不算交付。</footer>
</body></html>`;
}

function arg(name) {
  const i = process.argv.indexOf(name);
  if (i === -1 || i + 1 >= process.argv.length) return "";
  return process.argv[i + 1];
}

export function createServer({ roundsDir, host = "127.0.0.1", port = 8777 } = {}) {
  if (!roundsDir) throw new Error("需要轮次根目录");
  return http.createServer((req, res) => {
    // 只读：除 GET/HEAD 外一律 405，没有任何写入口。
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { "content-type": "text/plain; charset=utf-8", allow: "GET, HEAD" });
      res.end("只读页面：只接受 GET");
      return;
    }
    const url = new URL(req.url ?? "/", `http://${host}:${port}`);
    if (url.pathname !== "/" && url.pathname !== "/index.html") {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      res.end("只有 /");
      return;
    }
    // 每次请求重新读最新轮次。开着的页面自己再请求这一页，轮次变了就换上。
    let html;
    try { html = renderPage(buildView(roundsDir)); }
    catch (err) { html = renderPage({ error: `读轮次失败：${err && err.message ? err.message : String(err)}` }); }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    res.end(req.method === "HEAD" ? undefined : html);
  });
}

async function main() {
  const roundsDir = arg("--rounds");
  if (!roundsDir) {
    process.stderr.write("用法：node extensions/dashboard/server.mjs --rounds <轮次根目录> [--port 8777] [--host 127.0.0.1]\n");
    process.exitCode = 2;
    return;
  }
  const port = Number(arg("--port") || 8777);
  const host = arg("--host") || "127.0.0.1";
  const server = createServer({ roundsDir, host, port });
  server.listen(port, host, () => {
    process.stdout.write(`对影 · 能力现状（只读）：http://${host}:${port}/  轮次根：${roundsDir}\n`);
  });
}

const invoked = process.argv[1] && process.argv[1].replace(/\\/g, "/").endsWith("extensions/dashboard/server.mjs");
if (invoked) {
  main().catch(err => {
    process.stderr.write(`dashboard: ${err && err.message ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
