/**
 * decision-rules.mjs — 决策记录的可机械校验规则（唯一来源）
 *
 * 为什么单独成模块：同一套规则有两处用法——写的时候用 `scripts/decision-lint.mjs` 查文件，
 * 体检的时候由 `runDoctor` 查库。两处各写一份必然漂移，所以规则只在这里定义，
 * 两个入口都调 `checkDecisionNote()`。
 *
 * 边界：能正则拦住的事放这里；「理由是否真的成立」「影响面是否说全」这类判断，脚本不假装能查。
 *
 * 规则清单（每条对应 docs/决策写作.md 里的一句）：
 *   R1 frontmatter 要有 event / category / date，且 event 必须是 decision
 *   R2 标题就是检索键，必须符合「决定：…；因为：…」
 *   R3 检索键 12–40 字（这是索引长度，不是信息上限）
 *   R4 检索键不许出现模糊词
 *   R5 检索键不许带具体日期（时间归 date 字段）
 *   R6 正文六段齐全：背景／决定／理由／影响面／什么时候用到／可逆性
 *   R7 「理由」非空，且不能与「决定」一字不差
 *   R8 「什么时候用到」写成问法：不以「关于／说明／相关／本条」开头
 *   R9 正文不是空壳：六段每段非空，合计不少于 120 字
 *   R10 「要点」段若存在，2–5 条 bullet
 *   R12 「影响面」不能只写「无／没有／暂无」——写空等于没写
 *   R13 「什么时候用到」不能是空话（平时／需要的时候／必要时…）
 *
 * R11 留空是故意的：「理由是不是真理由」属判断类，脚本查不了。编号保留，避免后续加规则时错位。
 */

export const DECISION_SECTIONS = ["背景", "决定", "理由", "影响面", "什么时候用到", "可逆性"];

/** 摘要里出现就算空话的词。 */
export const VAGUE_WORDS = ["可能", "大概", "也许", "比较合适", "应该是", "差不多", "看情况"];

/** 检索键的受控句式。 */
export const DECISION_SUMMARY_RE = /^决定：(.+)；因为：(.+)$/;

/** 「什么时候用到」里出现就算空话的开头。 */
const IDLE_TRIGGER_RE = /^(平时|需要的时候|必要时|相关时|看情况|一般来说|有需要的时候)/;

/** 「影响面」只写这些等于没写。 */
const EMPTY_IMPACT_RE = /^(无|没有|暂无|不适用|不涉及|-|—|none)$/i;

const DATE_RE = /\d{4}-\d{2}-\d{2}|\d{4}年\d{1,2}月\d{1,2}日/;

/** 把文本拆成 frontmatter 与正文。未闭合头部按「没有 frontmatter」处理。 */
function splitFrame(text) {
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  if (!src.startsWith("---")) return { fm: "", body: src };
  const end = src.indexOf("\n---", 4);
  if (end < 0) return { fm: "", body: src };
  return { fm: src.slice(4, end), body: src.slice(end + 4) };
}

/** 按固定段名切正文；不认识的段忽略。 */
function sections(body) {
  const out = {};
  const found = [];
  for (const name of DECISION_SECTIONS) {
    const m = new RegExp("^##\\s*" + name + "\\s*$", "m").exec(body);
    if (m) found.push({ name, index: m.index, len: m[0].length });
  }
  found.sort((a, b) => a.index - b.index);
  for (let i = 0; i < found.length; i += 1) {
    const cur = found[i];
    const stop = i + 1 < found.length ? found[i + 1].index : body.length;
    out[cur.name] = body.slice(cur.index + cur.len, stop).trim();
  }
  return out;
}

const issue = (rule, message) => ({ rule, message });

/**
 * 校验一条决策记录。
 * @param {string} text Markdown 全文
 * @returns {{ rule: string, message: string }[]} 问题列表；空数组表示通过机械规则
 */
export function checkDecisionNote(text) {
  const issues = [];
  const { fm, body } = splitFrame(text);

  // R1
  for (const key of ["event", "category", "date"]) {
    if (!new RegExp("^" + key + ":", "m").test(fm)) issues.push(issue("R1", `缺 frontmatter: ${key}`));
  }
  if (fm && !/^event:\s*decision\s*$/m.test(fm)) issues.push(issue("R1", "frontmatter 的 event 必须是 decision"));

  // R2–R5
  const title = (body.match(/^#\s+(.+)$/m) || [])[1];
  const summary = title ? title.trim() : "";
  if (!summary) {
    issues.push(issue("R2", "缺标题（标题就是检索键）"));
  } else {
    if (!DECISION_SUMMARY_RE.test(summary)) issues.push(issue("R2", "检索键不符合「决定：…；因为：…」"));
    if (summary.length < 12) issues.push(issue("R3", `检索键太短（${summary.length} 字，至少 12）`));
    if (summary.length > 40) issues.push(issue("R3", `检索键太长（${summary.length} 字，最多 40）`));
    for (const w of VAGUE_WORDS) {
      if (summary.includes(w)) issues.push(issue("R4", `检索键含模糊词「${w}」`));
    }
    if (DATE_RE.test(summary)) issues.push(issue("R5", "检索键带具体日期（时间归 date 字段）"));
  }

  // R6
  const sec = sections(body);
  for (const s of DECISION_SECTIONS) {
    if (sec[s] === undefined) issues.push(issue("R6", `缺段：${s}`));
  }

  // R7
  if (sec["理由"] !== undefined) {
    if (!sec["理由"]) issues.push(issue("R7", "「理由」是空的"));
    else if (sec["决定"] !== undefined && sec["理由"] === sec["决定"]) issues.push(issue("R7", "「理由」和「决定」一字不差——没写为什么"));
  }

  // R8 / R13
  if (sec["什么时候用到"]) {
    const lines = sec["什么时候用到"].split("\n").map(l => l.replace(/^[-*+\s]+/, "").trim()).filter(Boolean);
    if (!lines.length) issues.push(issue("R8", "「什么时候用到」是空的"));
    for (const l of lines) {
      if (/^(关于|说明|相关|本条)/.test(l)) issues.push(issue("R8", `「什么时候用到」不是问法：${l.slice(0, 24)}`));
      if (IDLE_TRIGGER_RE.test(l)) issues.push(issue("R13", `「什么时候用到」像空话：${l.slice(0, 24)}`));
    }
  }

  // R12
  if (sec["影响面"] !== undefined) {
    const flat = sec["影响面"].replace(/[。.！!；;，,\s]/g, "");
    if (EMPTY_IMPACT_RE.test(flat)) issues.push(issue("R12", "「影响面」写空等于没写——写清谁不受影响、什么以后不能做"));
  }

  // R9
  const present = DECISION_SECTIONS.filter(s => sec[s] !== undefined);
  for (const s of present) {
    if (!sec[s]) issues.push(issue("R9", `「${s}」是空的——检索键丢的信息要在正文补回来`));
  }
  const chars = present.reduce((n, s) => n + (sec[s] || "").replace(/\s/g, "").length, 0);
  if (present.length === DECISION_SECTIONS.length && chars < 120) {
    issues.push(issue("R9", `正文合计只有 ${chars} 字，像空壳——请把理由与影响面写实`));
  }

  // R10
  const pointsM = /^##\s*要点\s*$/m.exec(body);
  if (pointsM) {
    const after = body.slice(pointsM.index + pointsM[0].length);
    const next = after.search(/^##\s/m);
    const block = next >= 0 ? after.slice(0, next) : after;
    const n = block.split("\n").filter(l => /^\s*[-*+]\s+/.test(l)).length;
    if (n < 2 || n > 5) issues.push(issue("R10", `「要点」应有 2–5 条，现在 ${n} 条`));
  }

  return issues;
}
