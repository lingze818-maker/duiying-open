export const specs = [
  ["相似度 %", 85, 0, 100],
  ["最少单数", 1, 1, 100],
  ["最少人数", 1, 1, 3],
  ["可用加分", 4, 0, 30],
  ["无关扣分", 8, 0, 30],
  ["采用加分", 12, 0, 30],
  ["修正上限 ±", 20, 0, 50],
];
export const norm = (x) =>
  x.normalize("NFKC").toLowerCase().replace(/\s/g, "").replace(/[×*]/g, "x");
export const normalize = (x) =>
  norm(x).replaceAll("外六角", "六角").replaceAll("螺丝", "螺栓");
const locks = (q) =>
  (q.match(/m\d+(?:x\d+)?|\d+|碳钢/g) || []).sort().join(",");
function similarity(a, b) {
  if (locks(a) !== locks(b)) return -1;
  const A = new Set(a),
    B = new Set(b);
  return (100 * [...A].filter((x) => B.has(x)).length) / new Set(a + b).size;
}
export function latest(events) {
  const m = new Map();
  for (const e of events) m.set(e.order, e);
  return [...m.values()];
}

export function applyVote(previous, i, t) {
  if (![1, 2, 3].includes(t)) throw new Error("无效反馈");
  const v = { ...previous };
  if (t === 3)
    for (const k in v) if (v[k] === 3 && k !== String(i)) delete v[k];
  if (v[i] === t) delete v[i];
  else
    Object.defineProperty(v, i, {
      value: t,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  return v;
}
// 输入已过权限与规格过滤的有序候选。每条事件保存该单的完整反馈快照。
export function rank(pool, q, events, c) {
  if (
    !Array.isArray(c) ||
    c.length !== specs.length ||
    specs.some(
      ([, _, min, max], i) =>
        !Number.isInteger(c[i]) || c[i] < min || c[i] > max,
    )
  )
    throw new Error("反馈配置越界");
  const past = latest(events).filter((e) => similarity(e.q, q) >= c[0]);
  return pool
    .map((r, j) => {
      const evidence = past.filter(
          (e) => Object.hasOwn(e.v, r.i) && [1, 2, 3].includes(e.v[r.i]),
        ),
        people = new Set(evidence.map((e) => e.user)).size;
      const raw = evidence.reduce(
        (s, e) => s + [0, c[3], -c[4], c[5]][e.v[r.i]],
        0,
      );
      const delta =
        evidence.length >= c[1] && people >= c[2]
          ? Math.max(-c[6], Math.min(c[6], raw))
          : 0;
      return { ...r, j, evidence, people, delta, score: 86 - 3 * j + delta };
    })
    .sort((a, b) => b.score - a.score || a.j - b.j);
}
