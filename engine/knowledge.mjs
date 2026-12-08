/**
 * knowledge.mjs — 从采购决策里提取知识候选（规格 2.4 的「生成」段）。
 *
 * 输入是冻结的决策记录：AI 的 Top5 候选、采购最终选码、改码记录、输入解析出的字段、
 * 最终选码的商品事实。输出四类候选：品牌别名、品名同义词、同物异码、类目匹配规则。
 *
 * 这里只产候选，不写库、不生效——写成草稿条目是 scripts/knowledge-candidates.mjs 的事，
 * 审核归 ingest 的 review 动作。证据不足（同一对词只出现一次且没人工确认）不产，
 * 避免把一次偶然当成规律。不改 doctor 既有五项检查的含义。
 */

/** 四类候选。 */
export const CANDIDATE_TYPES = new Set(["brand_alias", "name_synonym", "same_item_code", "category_rule"]);

/** 归一：全角转半角、去掉多余空白、小写。用于判「两个词是不是同一个」。 */
export function normalizeTerm(value) {
  return String(value ?? "")
    .replace(/[\uFF01-\uFF5E]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0))
    .replace(/\u3000/g, " ")
    .replace(/\s+/g, "")
    .toLowerCase();
}

function text(value) {
  return String(value ?? "").trim();
}

/** 决策记录里取字段，容忍写在 input / 顶层的两种写法。 */
function factsOf(d) {
  const input = d?.input ?? {};
  const selected = d?.selected_facts ?? {};
  return {
    caseId: text(d?.case_id),
    inputBrand: text(input.brand),
    inputName: text(input.name),
    inputCategory: text(input.category),
    selectedCode: text(d?.selected),
    selectedBrand: text(selected.brand),
    selectedName: text(selected.name),
    selectedCategory: text(selected.category) || text(input.category),
    candidates: Array.isArray(d?.candidates) ? d.candidates.map(c => text(typeof c === "string" ? c : c?.code)).filter(Boolean) : [],
    correctedFrom: text(d?.corrected_from),
    confirmed: d?.confirmed === true,
  };
}

/** 聚合器：同一个键的多条证据合并计数。 */
function collector() {
  const map = new Map();
  return {
    /** caseIds 可以是单个编号或编号数组；count 按例数累加，不是按调用次数。 */
    add(key, item, caseIds) {
      // key 要跟着对象走：后面排序会拿它做同类候选的稳定次序，丢了会在同类多条时崩。
      if (!map.has(key)) map.set(key, { key, ...item, count: 0, cases: [], confirmed: false });
      const slot = map.get(key);
      const ids = (Array.isArray(caseIds) ? caseIds : [caseIds]).filter(Boolean);
      slot.count += Math.max(1, ids.length);
      for (const id of ids) if (!slot.cases.includes(id)) slot.cases.push(id);
      if (item.confirmed) slot.confirmed = true;
      return slot;
    },
    values() {
      return [...map.values()];
    },
  };
}

/**
 * 提取四类候选。
 * @param {object[]} decisions 决策记录数组
 * @returns {object[]} 候选数组：{ type, key, from?, to?, category?, rule?, count, cases, confirmed, impact, evidence }
 */
export function extractKnowledgeCandidates(decisions) {
  if (!Array.isArray(decisions) || decisions.length === 0) return [];
  const brands = collector();
  const names = collector();
  const codes = collector();
  const rules = collector();
  const byCategory = new Map();

  for (const raw of decisions) {
    const d = factsOf(raw);
    if (!d.caseId) continue;
    const evidence = {
      case_id: d.caseId,
      input: { brand: d.inputBrand, name: d.inputName, category: d.inputCategory },
      candidates: d.candidates.slice(0, 5),
      selected: d.selectedCode,
    };

    // 1. 品牌别名：输入的品牌词与最终选码的品牌词不同。
    if (d.inputBrand && d.selectedBrand && normalizeTerm(d.inputBrand) !== normalizeTerm(d.selectedBrand)) {
      brands.add(`brand:${normalizeTerm(d.inputBrand)}->${normalizeTerm(d.selectedBrand)}`, {
        type: "brand_alias", from: d.inputBrand, to: d.selectedBrand, confirmed: d.confirmed, evidence: [evidence],
      }, d.caseId);
    }

    // 2. 品名同义词：输入的品名与最终选码的品名不同（归一后仍不同）。
    if (d.inputName && d.selectedName && normalizeTerm(d.inputName) !== normalizeTerm(d.selectedName)) {
      names.add(`name:${normalizeTerm(d.inputName)}->${normalizeTerm(d.selectedName)}`, {
        type: "name_synonym", from: d.inputName, to: d.selectedName, confirmed: d.confirmed, evidence: [evidence],
      }, d.caseId);
    }

    // 3. 同物异码：AI 的首选与采购选的不一样——两者指同一件货，但编码不同。
    //    改码记录里有来源时用改码来源，否则用 AI 首选。
    const aiFirst = d.correctedFrom || d.candidates[0] || "";
    if (aiFirst && d.selectedCode && aiFirst !== d.selectedCode) {
      codes.add(`code:${aiFirst}->${d.selectedCode}`, {
        type: "same_item_code", from: aiFirst, to: d.selectedCode, confirmed: d.confirmed, evidence: [evidence],
      }, d.caseId);
    }

    // 类目规则用得到：按类目攒同一批决策。
    const cat = d.selectedCategory || d.inputCategory;
    if (cat) {
      if (!byCategory.has(cat)) byCategory.set(cat, []);
      byCategory.get(cat).push(d);
    }
  }

  // 4. 类目匹配规则：同一类目下 ≥2 条决策选了同一品牌，且输入品牌与它不同或没给。
  //    只报「这一类通常选这个品牌」，不报更复杂的规则——规则卡要人能读懂、能审核。
  for (const [category, list] of byCategory) {
    if (list.length < 2) continue;
    const tally = new Map();
    for (const d of list) {
      if (!d.selectedBrand) continue;
      const key = normalizeTerm(d.selectedBrand);
      if (!tally.has(key)) tally.set(key, { brand: d.selectedBrand, cases: [], confirmed: false });
      const slot = tally.get(key);
      slot.cases.push(d.caseId);
      if (d.confirmed) slot.confirmed = true;
    }
    for (const [key, slot] of tally) {
      if (slot.cases.length < 2) continue;
      // 输入里明确要的就是这个品牌，就不算「规则」——那是照办，不是推断。
      const askedSame = list.some(d => normalizeTerm(d.inputBrand) === key && d.caseId && slot.cases.includes(d.caseId));
      if (askedSame && slot.cases.length === list.length) continue;
      rules.add(`rule:${category}:${key}`, {
        type: "category_rule", category, rule: `这一类通常选品牌「${slot.brand}」`,
        from: category, to: slot.brand, confirmed: slot.confirmed,
        evidence: list.filter(d => slot.cases.includes(d.caseId)).slice(0, 5).map(d => ({
          case_id: d.caseId,
          input: { brand: d.inputBrand, name: d.inputName, category },
          candidates: d.candidates.slice(0, 5),
          selected: d.selectedCode,
        })),
      }, slot.cases);
    }
  }

  const all = [...brands.values(), ...names.values(), ...codes.values(), ...rules.values()];
  // 证据不足不产：只出现过一次，且没有任何一条是人工确认过的。
  const kept = all.filter(c => c.count >= 2 || c.confirmed);
  kept.sort((a, b) => (b.count - a.count) || a.type.localeCompare(b.type) || a.key.localeCompare(b.key));
  return kept.map(c => ({
    ...c,
    evidence: c.evidence.slice(0, 5),
    impact: {
      cases: c.cases.length,
      categories: [...new Set(c.evidence.map(e => e.input?.category).filter(Boolean))],
    },
  }));
}

/** 候选给人看的一行说明：写周报、写草稿摘要都用它。 */
export function describeCandidate(c) {
  const what = {
    brand_alias: () => `品牌别名：${c.from} → ${c.to}`,
    name_synonym: () => `品名同义词：${c.from} → ${c.to}`,
    same_item_code: () => `同物异码：${c.from} ↔ ${c.to}`,
    category_rule: () => `类目规则：${c.category} — ${c.rule}`,
  }[c.type];
  const base = what ? what() : `${c.type}: ${c.key}`;
  return `${base}（${c.count} 次，${c.cases.length} 例${c.confirmed ? "，含人工确认" : ""}）`;
}
