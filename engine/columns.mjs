/**
 * columns.mjs — Wiki 共创栏目与模板（规格 2.6，步骤 13）。
 *
 * 三件事，都不新开服务、不建数据库：
 * - 栏目配置：一个 JSON 文件声明栏目名、模板、补充人、审核人、绑定的类目与规则；
 *   人从哪来沿用 authz 的 users / groups——这里只校验，不另存一份名单。
 * - 生效规则卡：扫根里「已审核通过、属于某栏目、声明了规则」的知识卡，给出此刻真正生效的
 *   规则集合。规则卡本身仍走 ingest 写入与 review 审核，这里只是读。
 * - 推荐判定：拿规则卡约束去验一条推荐（客方品牌优先、精确型号硬约束）。纯函数，
 *   推荐排序由评测侧验；知识侧只回答「规则卡在不在、生不生效、这条推荐违没违」。
 */
import fs from "node:fs";
import { walkMarkdown, readFrontmatterOnly, resolvedRoot, SKIP_DIRS } from "./scan.mjs";
import { reviewStatusOf } from "./lib.mjs";

/** 栏目模板：决定这张卡该有哪些规范字段。 */
export const COLUMN_TEMPLATES = new Set(["general", "product_basic", "category_special"]);

/**
 * 规则卡能声明的约束。清单外一律拒绝，避免规则自由发挥。
 * - brand_pinned：客方指定品牌时，推荐不得换牌
 * - model_lock：给了精确型号时，型号硬约束
 * - low_confidence_refuse：输入置信度低于阈值时，应当拒答而不是硬给推荐（阈值走 rule_args.min，缺省 0.5）
 * - require_exact_code：输入给了精确编码时，推荐码必须就是它
 * - category_tendency：这一类「通常」选某品牌（倾向，不是约束；用 `tendencyFor` 查，不进违规判定）
 */
export const COLUMN_RULES = new Set(["brand_pinned", "model_lock", "low_confidence_refuse", "require_exact_code", "category_tendency"]);

/** 规则参数与适用范围的格式：`k=v;k=v`（分号分隔，逗号留给品牌名这类值）。 */
export function parseRuleArgs(raw) {
  const out = {};
  for (const part of String(raw ?? "").split(/[;；]/)) {
    const m = part.match(/^([A-Za-z_][\w-]*)\s*=\s*(.*)$/);
    if (m && m[2].trim()) out[m[1].trim()] = m[2].trim();
  }
  return out;
}

/** 读栏目配置。接受 `{ columns: [...] }` 或直接一个数组。读不到 / 不是合法 JSON 都返回 error。 */
export function readColumnsConfig(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (err) {
    return { error: `读不到栏目配置（${file}）：${err && err.message ? err.message : String(err)}` };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return { error: `栏目配置不是合法 JSON（${file}）：${err && err.message ? err.message : String(err)}` };
  }
  const columns = Array.isArray(parsed) ? parsed : parsed?.columns;
  if (!Array.isArray(columns)) return { error: "栏目配置要有 columns 数组（或直接是一个数组）" };
  return { columns };
}

/** authz 配置里登记过的人与组：用户 id、各用户所属组、可选的顶层 groups 声明。 */
export function knownPrincipals(authzConfig) {
  const out = new Set();
  for (const [id, user] of Object.entries(authzConfig?.users ?? {})) {
    out.add(id);
    for (const g of user?.groups ?? []) out.add(String(g));
  }
  const groups = authzConfig?.groups;
  if (Array.isArray(groups)) for (const g of groups) out.add(String(g));
  else if (groups && typeof groups === "object") for (const g of Object.keys(groups)) out.add(String(g));
  return out;
}

/**
 * 校验栏目配置。缺补充人 / 审核人、模板不在清单、栏目名重复、引用了没登记的人或组，
 * 一律报错并列出全部问题——配置错了要一次看全，不要改一个报一个。
 */
export function validateColumns(columns, authzConfig) {
  const errors = [];
  if (!Array.isArray(columns)) return { ok: false, errors: ["columns 要是数组"] };
  const principals = knownPrincipals(authzConfig);
  const seen = new Set();
  columns.forEach((col, i) => {
    const at = `第 ${i + 1} 栏${col && typeof col.name === "string" && col.name.trim() ? `「${col.name.trim()}」` : ""}`;
    if (!col || typeof col !== "object" || Array.isArray(col)) { errors.push(`${at}：不是对象`); return; }
    const name = String(col.name ?? "").trim();
    if (!name) errors.push(`${at}：缺栏目名（name）`);
    else if (seen.has(name)) errors.push(`${at}：栏目名重复`);
    else seen.add(name);
    const template = String(col.template ?? "").trim();
    if (!template) errors.push(`${at}：缺模板（template）`);
    else if (!COLUMN_TEMPLATES.has(template)) errors.push(`${at}：模板不认识（${template}），只能是 ${[...COLUMN_TEMPLATES].join(" / ")}`);
    for (const key of ["contributors", "reviewers"]) {
      const list = col[key];
      if (!Array.isArray(list) || list.length === 0) {
        errors.push(`${at}：${key === "contributors" ? "补充人（contributors）" : "审核人（reviewers）"}不能为空`);
        continue;
      }
      for (const who of list) {
        const raw = String(who ?? "").trim();
        if (!raw) { errors.push(`${at}：${key} 里有空项`); continue; }
        const principal = raw.startsWith("group:") ? raw.slice(6) : raw;
        if (!principals.has(principal)) errors.push(`${at}：${key} 里的「${raw}」没有在权限表（users / groups）里登记`);
      }
    }
    const rules = col.rules ?? [];
    if (!Array.isArray(rules)) errors.push(`${at}：rules 要是数组`);
    else for (const r of rules) if (!COLUMN_RULES.has(String(r))) errors.push(`${at}：规则不认识（${r}），只能是 ${[...COLUMN_RULES].join(" / ")}`);
  });
  return errors.length ? { ok: false, errors } : { ok: true, errors: [] };
}

/** 按类目找栏目：先精确匹配，再 `*` 兜底（category 缺省也当 `*`）。都无就 null，不猜。 */
export function columnForCategory(columns, category) {
  const cat = String(category ?? "").trim();
  if (!Array.isArray(columns)) return null;
  if (cat) {
    const exact = columns.find(c => String(c?.category ?? "").trim() === cat);
    if (exact) return exact;
  }
  return columns.find(c => {
    const c2 = String(c?.category ?? "*").trim() || "*";
    return c2 === "*";
  }) ?? null;
}

/**
 * 扫根里此刻生效的规则集合（`brand_pinned` / `model_lock` / `low_confidence_refuse` / `require_exact_code`）。
 * 生效 = `entry_kind: knowledge` + `review_status: approved` + 卡上 `column` 指向这个栏目 + 声明了受控 `rule`。
 * 草稿、别的栏目、别的规则一概不算——参数不对就返回空集合，不猜。
 */
export function activeRules(root, columnName, skip = SKIP_DIRS) {
  const out = new Set();
  const want = String(columnName ?? "").trim();
  if (!want) return out;
  const rootFwd = resolvedRoot(root);
  for (const file of walkMarkdown(rootFwd, skip)) {
    const fm = readFrontmatterOnly(file);
    if (String(fm.get("entry_kind") ?? "").trim().toLowerCase() !== "knowledge") continue;
    if (reviewStatusOf(fm) !== "approved") continue;
    if (String(fm.get("column") ?? "").trim() !== want) continue;
    const rule = String(fm.get("rule") ?? "").trim();
    if (COLUMN_RULES.has(rule)) out.add(rule);
  }
  return out;
}

/**
 * 同一次扫描，但把规则卡的参数与适用范围一起带出来。
 * 判定要不要用这条规则，是调用方按现场条件的事（`ruleApplies` 只做逐项比对，不做推断）。
 * @returns {{ path: string, rule: string, args: object, appliesTo: object }[]}
 */
export function activeRuleCards(root, columnName, skip = SKIP_DIRS) {
  const out = [];
  const want = String(columnName ?? "").trim();
  if (!want) return out;
  const rootFwd = resolvedRoot(root);
  for (const file of walkMarkdown(rootFwd, skip)) {
    const fm = readFrontmatterOnly(file);
    if (String(fm.get("entry_kind") ?? "").trim().toLowerCase() !== "knowledge") continue;
    if (reviewStatusOf(fm) !== "approved") continue;
    if (String(fm.get("column") ?? "").trim() !== want) continue;
    const rule = String(fm.get("rule") ?? "").trim();
    if (!COLUMN_RULES.has(rule)) continue;
    out.push({
      path: String(file).replace(/\\/g, "/").replace(rootFwd + "/", ""),
      rule,
      args: parseRuleArgs(fm.get("rule_args")),
      appliesTo: parseRuleArgs(fm.get("applies_to")),
      category: String(fm.get("category") ?? "").trim(),
    });
  }
  return out;
}

/**
 * 规则的适用范围是否匹配现场条件：逐项比，全中才算适用。
 * 场景没给某个维度时这条规则不适用（不替人放宽）；`applies_to` 为空表示不限条件。
 */
export function ruleApplies(appliesTo, context = {}) {
  const norm = v => String(v ?? "").trim().toLowerCase();
  for (const [key, want] of Object.entries(appliesTo ?? {})) {
    const got = context?.[key];
    if (got == null || !String(got).trim()) return false;
    if (norm(got) !== norm(want)) return false;
  }
  return true;
}

/**
 * 查某个类目下的「倾向品牌」：`rule: category_tendency` 的卡，`rule_args.to` 就是倾向的那个品牌。
 * 这是**倾向不是约束**——命中时只说明「这一类平时多选它」，不判违规、不参与 `checkRecommendation`。
 * 卡的类目取自 `category` 字段或 `applies_to.category`；两者都没有就按不限类目处理（调用方传 category 为 null 时）。
 * @returns {{ brand: string, path: string, category: string }[]}
 */
export function tendencyFor(root, columnName, category, skip = SKIP_DIRS) {
  const want = String(category ?? "").trim();
  const out = [];
  for (const card of activeRuleCards(root, columnName, skip)) {
    if (card.rule !== "category_tendency") continue;
    const brand = String(card.args.to ?? "").trim();
    if (!brand) continue;
    const cardCategory = String(card.category ?? card.appliesTo.category ?? "").trim();
    if (want && cardCategory && cardCategory !== want) continue;
    out.push({ brand, path: card.path, category: cardCategory });
  }
  return out;
}

/**
 * 查根里全部的 MPM 匹配失败记录（`event: mpm_mismatch` 的知识条目）。
 * 被人否决（rejected）也照样列出——记录是「发生过这件事」，审只是决定要不要动手处理。
 * @returns {{ path: string, caseId: string, status: string }[]}
 */
export function scanIssues(root, skip = SKIP_DIRS) {
  const out = [];
  const rootFwd = resolvedRoot(root);
  for (const file of walkMarkdown(rootFwd, skip)) {
    const fm = readFrontmatterOnly(file);
    if (String(fm.get("event") ?? "").trim() !== "mpm_mismatch") continue;
    const md = fs.readFileSync(file, "utf8");
    const m = md.match(/^-\s*用例[：:]\s*(.+)$/m);
    out.push({
      path: String(file).replace(/\\/g, "/").replace(rootFwd + "/", ""),
      caseId: m ? m[1].trim() : "",
      status: reviewStatusOf(fm),
    });
  }
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

/**
 * 拿生效规则验一条推荐。回答四类问题：客方给了品牌没被换掉、给了精确型号没被换成别的型号、
 * 低置信时该拒答却给了推荐、要求精确编码时推荐码不是它。
 * 返回 { ok, violations: [{ rule, reason }] }；没给输入字段的规则不参与判定（不猜）。
 * @param {{ rules: Set<string>|string[], ruleArgs?: object, input: object, recommendation: object }} p
 */
export function checkRecommendation({ rules, ruleArgs = {}, input = {}, recommendation = {} }) {
  const active = rules instanceof Set ? rules : new Set(rules ?? []);
  const violations = [];
  const norm = v => String(v ?? "").trim().toLowerCase().replace(/\s+/g, "");
  const inBrand = norm(input.brand);
  const recBrand = norm(recommendation.brand);
  if (active.has("brand_pinned") && inBrand && recBrand && inBrand !== recBrand) {
    violations.push({ rule: "brand_pinned", reason: `客方指定品牌「${input.brand}」，推荐换成了「${recommendation.brand}」` });
  }
  const inModel = norm(input.model);
  const recModel = norm(recommendation.model);
  if (active.has("model_lock") && inModel && recModel && inModel !== recModel) {
    violations.push({ rule: "model_lock", reason: `给了精确型号「${input.model}」，推荐是「${recommendation.model}」` });
  }
  // 低置信可拒答：输入带了置信度且低于阈值时，给了推荐就算违规（阈值可被规则卡的 rule_args.min 覆盖）。
  const inConfidence = Number(input.confidence);
  if (active.has("low_confidence_refuse") && Number.isFinite(inConfidence)) {
    const min = Number(ruleArgs?.low_confidence_refuse?.min ?? 0.5);
    const gaveRec = String(recommendation.code ?? "").trim() || String(recommendation.brand ?? "").trim();
    if (inConfidence < min && gaveRec) {
      violations.push({ rule: "low_confidence_refuse", reason: `置信度 ${input.confidence} 低于 ${min}，本应拒答却给了推荐` });
    }
  }
  // 精确编码：输入给了编码时，推荐码必须就是它（不是同物、不是近似）。
  const exactCode = norm(input.exact_code);
  if (active.has("require_exact_code") && exactCode) {
    const recCode = norm(recommendation.code);
    if (recCode && recCode !== exactCode) {
      violations.push({ rule: "require_exact_code", reason: `要求精确编码「${input.exact_code}」，推荐是「${recommendation.code}」` });
    }
  }
  return { ok: violations.length === 0, violations };
}
