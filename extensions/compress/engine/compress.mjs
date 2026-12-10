/**
 * extensions/compress/engine/compress.mjs — 记忆条目的分层压缩（扩展件）
 *
 * 验收标准不是「人读得懂」，是「AI 接手任务时不偏离」。所以压缩按信息类型分级，
 * 不按比例删：
 *
 *   约束层（决定／影响面／可逆性）——一个字都不动；删了 AI 会做出已被否决的决定
 *   索引层（检索键／什么时候用到）——保留，它负责被召回
 *   证据层（理由）——保留首句；细节可压，但不能全删
 *   叙述层（背景）——压成一句
 *
 * 不做的事：不调模型、不改原文、不写库。压缩产物是新的文本，原条目由调用方保留。
 * 非结构条目（没有六段）走兜底：首段前两句 + 高频词。
 */
import { tokenize, parseFrontmatter } from "../../../engine/lib.mjs";

/** 约束层：一字不动。 */
export const CONSTRAINT_SECTIONS = ["决定", "影响面", "可逆性"];
/** 索引层：完整保留。 */
export const INDEX_SECTIONS = ["什么时候用到"];
/** 证据层：保留首句。 */
export const EVIDENCE_SECTIONS = ["理由"];
/** 叙述层：压成一句。 */
export const NARRATIVE_SECTIONS = ["背景"];

const CN_END = /[。！？；\n]/;

/** 取一段的首句；首句过短（<15 字）时再取一句，避免「略」这种没有信息量的首句。 */
export function firstSentence(text, minLen = 15) {
  const raw = String(text ?? "").replace(/^\s*[-*+]\s+/gm, "").replace(/\s+/g, " ").trim();
  if (!raw) return "";
  let out = "";
  let idx = 0;
  while (idx < raw.length && out.length < minLen) {
    const rest = raw.slice(idx);
    const m = rest.search(CN_END);
    if (m < 0) { out = raw; break; }
    out += rest.slice(0, m + 1);
    idx += m + 1;
  }
  return out.trim();
}

/** 把正文按已知段名切开，返回 [{ name, body }]；不认识的段落原样归入 name: null。 */
export function splitSections(body) {
  const names = [...CONSTRAINT_SECTIONS, ...INDEX_SECTIONS, ...EVIDENCE_SECTIONS, ...NARRATIVE_SECTIONS];
  const marks = [];
  for (const name of names) {
    const m = new RegExp("^##\\s*" + name + "\\s*$", "m").exec(body);
    if (m) marks.push({ name, index: m.index, len: m[0].length });
  }
  if (!marks.length) return [{ name: null, body: body.trim() }];
  marks.sort((a, b) => a.index - b.index);
  const out = [];
  if (marks[0].index > 0) {
    const head = body.slice(0, marks[0].index).trim();
    if (head) out.push({ name: null, body: head });
  }
  for (let i = 0; i < marks.length; i += 1) {
    const cur = marks[i];
    const stop = i + 1 < marks.length ? marks[i + 1].index : body.length;
    out.push({ name: cur.name, body: body.slice(cur.index + cur.len, stop).trim() });
  }
  return out;
}

/** 从正文里取高频词（复用引擎的分词，不新增分词器）。 */
export function topTerms(text, limit = 6) {
  const counts = new Map();
  for (const t of tokenize(String(text ?? ""))) {
    if (t.length < 2) continue;
    counts.set(t, (counts.get(t) || 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, limit).map(([t]) => t);
}

/**
 * 压缩一条记忆。
 * @param {string} text Markdown 全文
 * @param {{ narrativeMax?: number, pointsPerSection?: number }} [opts]
 * @returns {null | {
 *   key: string,
 *   points: string[],
 *   body: string,
 *   dropped: string[],
 *   constraintIntact: boolean,
 *   structured: boolean,
 * }}
 *   `constraintIntact` 表示约束层三段与原文逐字一致——调用方可以据此拒绝有损产物。
 */
export function compressNote(text, opts = {}) {
  const src = String(text ?? "");
  if (!src.trim()) return null;
  const fm = parseFrontmatter(src);
  const fmEnd = src.startsWith("---") ? src.indexOf("\n---", 4) : -1;
  const body = fmEnd >= 0 ? src.slice(fmEnd + 4) : src;
  const key = ((body.match(/^#\s+(.+)$/m) || [])[1] || "").trim();
  const parts = splitSections(body);
  const structured = parts.some(p => p.name !== null);
  const narrativeMax = Number.isFinite(opts.narrativeMax) ? opts.narrativeMax : 60;
  const dropped = [];

  if (!structured) {
    // 兜底：没有六段结构。只做截断，不假装是摘要——首两句 + 指向原文。
    // 不抽关键词：中文没有分词时 bigram 抽出来的是「天试」「了一」这类碎片，比不抽更误导。
    const flat = (parts[0]?.body ?? body).replace(/^#\s+.+\n+/, "").trim();
    const lead = firstSentence(flat, 40);
    return {
      key: key || lead.slice(0, 40),
      points: [],
      body: lead,
      dropped: flat.length > lead.length ? [`无结构条目：截取首两句（原 ${flat.length} 字 → ${lead.length} 字），完整内容看原文`] : [],
      constraintIntact: true,
      structured: false,
    };
  }

  const outBody = [];
  const points = [];
  let constraintIntact = true;

  for (const p of parts) {
    if (p.name === null) {
      if (p.body) outBody.push(p.body);
      continue;
    }
    if (CONSTRAINT_SECTIONS.includes(p.name)) {
      outBody.push(`## ${p.name}\n\n${p.body}`);
      points.push(firstSentence(p.body));
      continue;
    }
    if (INDEX_SECTIONS.includes(p.name)) {
      outBody.push(`## ${p.name}\n\n${p.body}`);
      continue;
    }
    if (EVIDENCE_SECTIONS.includes(p.name)) {
      const kept = firstSentence(p.body, 10);
      if (kept !== p.body) dropped.push(`${p.name}：保留首句，省略 ${p.body.length - kept.length} 字展开`);
      outBody.push(`## ${p.name}\n\n${kept}${kept && !CN_END.test(kept.slice(-1)) ? "。" : ""}`);
      continue;
    }
    if (NARRATIVE_SECTIONS.includes(p.name)) {
      const kept = firstSentence(p.body, 10);
      const cut = kept.length > narrativeMax ? `${kept.slice(0, narrativeMax)}…` : kept;
      if (cut.length < p.body.length) dropped.push(`${p.name}：压成一句（原 ${p.body.length} 字 → ${cut.length} 字）`);
      outBody.push(`## ${p.name}\n\n${cut}`);
      continue;
    }
    outBody.push(`## ${p.name}\n\n${p.body}`);
  }

  // 约束层必须与原文逐字一致——不一致就说明压缩越界了，宁可让步调用方拒收。
  const origSections = new Map(parts.filter(p => p.name).map(p => [p.name, p.body]));
  const newSections = new Map(splitSections(outBody.join("\n\n")).filter(p => p.name).map(p => [p.name, p.body]));
  for (const name of CONSTRAINT_SECTIONS) {
    if (!origSections.has(name)) continue;
    if ((newSections.get(name) ?? "") !== origSections.get(name)) constraintIntact = false;
  }

  return {
    key: key || firstSentence(body, 20),
    points: points.filter(Boolean),
    body: outBody.join("\n\n"),
    dropped,
    constraintIntact,
    structured: true,
  };
}
