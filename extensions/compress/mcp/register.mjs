/**
 * extensions/compress/mcp/register.mjs — 压缩构件的 MCP 注册件（供主 server 软加载）
 *
 * 主 server 启动时 try 加载这个文件：成功就多一个 `memory_compress`，
 * 目录不在或加载失败就保持原来的工具集，行为逐位不变。
 *
 * 这一版只做「压缩并返回三层」，**不写库**——落库要带 derived_from、原文保留，
 * 那是下一步；现在给调用方看结果、自己决定要不要落。
 */
import fs from "node:fs";
import path from "node:path";
import { compressNote } from "../engine/compress.mjs";

export const tools = [
  {
    name: "memory_compress",
    description: "把一条长记忆压成三层（检索键 / 要点 / 正文），用来把约束以最小体积带到下一次接手。按信息类型分级：决定、影响面、可逆性一字不动；理由留首句；背景压成一句。只做抽取，不调模型、不写库；原文由调用方保留。给 text（全文）或 path + root（库内相对路径）二者之一。",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string", description: "要压缩的 Markdown 全文（与 path 二选一）" },
        path: { type: "string", description: "库内相对路径（需要同时给 root）：从检索结果里原样取" },
        root: { type: "array", items: { type: "string" }, description: "语料根（给 path 时必填，单值即可）" },
      },
    },
  },
];

/** 把压缩结果渲染成调用方一眼能读的形状。 */
function render(key, r) {
  const lines = [`检索键：${r.key || "（无标题）"}`];
  if (r.points.length) lines.push("", "要点：", ...r.points.map(p => `- ${p}`));
  lines.push("", "正文（压缩后）：", "", r.body);
  lines.push("", `约束层完整：${r.constraintIntact ? "是" : "**否——这份产物不该用，请回原文**"}`);
  if (r.dropped.length) lines.push(`省掉了什么：${r.dropped.join("；")}`);
  if (!r.structured) lines.push("说明：这条没有六段结构，只做了截断，不是摘要。");
  return lines.join("\n");
}

/**
 * 处理 memory_compress。不是这个工具就返回 null（让主 server 继续分发给其它工具）。
 * @returns {Promise<{text: string, isError?: boolean}|null>}
 */
export async function call(name, args = {}) {
  if (name !== "memory_compress") return null;
  let text = String(args.text ?? "");
  if (!text.trim() && args.path) {
    const roots = Array.isArray(args.root) ? args.root.filter(Boolean) : [];
    if (!roots.length) return { isError: true, text: "给了 path 就要给 root（库的根目录）" };
    // 统一分隔符再比：Windows 上 path.resolve 给反斜杠、resolvedRoot 可能给正斜杠，
    // 直接比较会把手里的合法路径判成越界。
    const norm = p => path.resolve(p).replace(/\\/g, "/");
    const rootAbs = norm(roots[0]);
    const abs = norm(path.join(rootAbs, String(args.path)));
    const inside = abs === rootAbs || abs.startsWith(rootAbs + "/");
    if (!inside) return { isError: true, text: "path 越出了 root：只能读库内相对路径" };
    try { text = fs.readFileSync(abs, "utf8"); }
    catch (err) { return { isError: true, text: `读不到这条：${err && err.message ? err.message : String(err)}` }; }
  }
  if (!text.trim()) return { isError: true, text: "text 与 path 至少给一个" };
  try {
    const r = compressNote(text);
    if (!r) return { isError: true, text: "没有可压缩的内容" };
    return { text: render(r.key, r), isError: false };
  } catch (err) {
    return { isError: true, text: `压缩失败：${err && err.message ? err.message : String(err)}` };
  }
}
