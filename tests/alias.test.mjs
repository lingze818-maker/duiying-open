import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { search } from "../engine/core.mjs";
import { ingest } from "../engine/ingest.mjs";
import { aliasOf, aliasCardOf } from "../engine/lib.mjs";
import { readFrontmatterOnly } from "../engine/scan.mjs";

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "duiying-alias-"));
}

function put(root, rel, body) {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, body, "utf8");
  return rel;
}

/** 一个商品条目：标题里没有「量角器」二字，字面查不到它。 */
function product(root) {
  return put(root, "products/001.md", [
    "---", "entry_kind: product", "date: 2026-09-08", "material_code: C001", "---", "",
    "# 加厚铝合金方管靠尺", "", "品牌：甲牌；规格：25*76*2mm*3m；类目：其它尺类", "",
  ].join("\n"));
}

/** 一张别名卡：人平时叫「量角器」，指向那个商品。 */
function aliasCard(root, { review = "approved", relType = "exact", alias = "量角器", target = "products/001.md", extra = "" } = {}) {
  const fm = [
    "---", "entry_kind: knowledge", "date: 2026-12-08",
    review ? `review_status: ${review}` : "",
    `relation_type: ${relType}`, `relation_target: ${target}`, `alias: ${alias}`, extra, "---", "",
    "# 别名卡", "", "人平时把这种靠尺叫「量角器」。", "",
  ].filter(l => l !== "").join("\n");
  return put(root, "knowledge/alias.md", fm);
}

// 关掉联想扩散：别名卡正文里也有生词，扩散会把目标带出来，那就测不出「扩展」本身了。
const hitsOf = (root, kw) => search({ roots: [root], keywords: [kw], limit: 10, rerank: false, useLinks: false });

test("别名: 已生效的别名卡让生词召回到目标条目，并标出是哪张卡带进来的", () => {
  const root = tmp();
  product(root);
  aliasCard(root);
  const r = hitsOf(root, "量角器");
  const hit = r.results.find(x => x.path === "products/001.md");
  assert.ok(hit, "「量角器」应通过别名卡召回到商品：" + JSON.stringify(r.results.map(x => x.path)));
  assert.equal(hit.via_alias, "knowledge/alias.md", "结果要标出来路");
});

test("别名: 没有别名卡时，生词照旧召回不到（证明上面那条是扩展带来的）", () => {
  const root = tmp();
  product(root);
  const r = hitsOf(root, "量角器");
  assert.equal(r.results.some(x => x.path === "products/001.md"), false);
});

test("别名: 草稿卡、错误关系、非同物类关系都不扩展", () => {
  for (const [label, opts] of [
    ["草稿", { review: "draft" }],
    ["错误关系", { relType: "wrong" }],
    ["同型号不同配置", { relType: "variant_config" }],
    ["业务可替代", { relType: "business_alt" }],
  ]) {
    const root = tmp();
    product(root);
    aliasCard(root, opts);
    const r = hitsOf(root, "量角器");
    assert.equal(r.results.some(x => x.path === "products/001.md"), false, label + " 不该扩展");
  }
});

test("别名: 原词查询照常命中目标条目（扩展不改变原有行为）", () => {
  const root = tmp();
  product(root);
  aliasCard(root);
  const r = hitsOf(root, "靠尺");
  const hit = r.results.find(x => x.path === "products/001.md");
  assert.ok(hit, "查商品名里的词应直接命中");
  assert.equal(hit.via_alias, undefined, "直接命中的不该标成别名带来的");
});

test("别名: 写入接口要求别名与关系成对；写了别名没给关系就拒绝且不写库", () => {
  const root = tmp();
  const base = ingest({ root, channel: "zcode", summary: "基础条目", content: "基础内容。" });
  assert.ok(base.file, base.error);
  const targetRel = path.relative(root, base.file).split(path.sep).join("/");

  const bad = ingest({ root, channel: "zcode", summary: "只有别名", content: "说明。", alias: "量角器" });
  assert.ok(bad.error);
  assert.match(bad.error, /别名（alias）要有目标/);

  const ok = ingest({
    root, channel: "zcode", summary: "别名卡", content: "人平时叫它量角器。",
    entry_kind: "knowledge", relation_type: "exact", relation_target: targetRel, alias: "量角器, 刮尺",
  });
  assert.ok(ok.file, ok.error);
  const md = fs.readFileSync(ok.file, "utf8");
  assert.match(md, /^alias: 量角器, 刮尺$/m);

  const fm = readFrontmatterOnly(ok.file);
  assert.deepEqual(aliasOf(fm), ["量角器", "刮尺"]);
  const card = aliasCardOf(fm);
  assert.equal(card.target, targetRel);
  assert.equal(card.type, "exact");
});

test("别名: 头部太长（超过 4KB）的条目按不是别名卡处理，不影响检索", () => {
  const root = tmp();
  product(root);
  const long = ["---", "entry_kind: knowledge", "relation_type: exact", "relation_target: products/001.md", "alias: 量角器", "note: " + "x".repeat(5000), "---", "", "# 长头部", ""].join("\n");
  put(root, "knowledge/huge.md", long);
  const r = hitsOf(root, "量角器");
  assert.equal(r.results.some(x => x.path === "products/001.md"), false, "超长头部不当作别名卡");
  assert.equal(r.results.length >= 0, true, "检索本身不崩");
});
