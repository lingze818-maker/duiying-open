import test from "node:test";
import assert from "node:assert/strict";
import {
  rank,
  normalize,
  specs,
  applyVote,
} from "../extensions/feedback/rank.mjs";
const q = normalize("六角螺栓 M8×30");
const pool = [{ i: "a" }, { i: "b" }];
const config = specs.map((s) => s[1]);
const e = { order: "1", q, user: "A", v: { b: 3 } };
const run = (events, c = config) => rank(pool, q, events, c);
test("改选只保留一个采用项，撤回不复活旧票", () => {
  const v = applyVote(e.v, "a", 3);
  assert.deepEqual(v, { a: 3 });
  assert.deepEqual(applyVote(v, "a", 3), {});
  assert.equal(run([e, { ...e, v }])[0].i, "a");
  assert.deepEqual(e.v, { b: 3 });
});
test("重复单、同人、不同人，达到双门槛才生效", () => {
  const c = [85, 2, 2, ...config.slice(3)];
  const second = { ...e, order: "2" };
  assert.equal(run([e, e, second], c)[0].i, "a");
  assert.equal(run([e, { ...second, user: "B" }], c)[0].i, "b");
  assert.equal(run([e, second])[0].delta, 20);
});
test("同义词与规格隔离，负反馈不新增候选", () => {
  assert.equal(
    rank(pool, normalize("M8*30 外六角螺丝"), [e], config)[0].i,
    "b",
  );
  for (const other of ["六角螺栓 M8×50", "304 六角螺栓 M8×30"])
    assert.equal(
      rank(pool, normalize(other), [e], [0, ...config.slice(1)])[0].i,
      "a",
    );
  assert.equal(run([{ ...e, v: { a: 2, x: 3 } }])[0].i, "b");
  assert.equal(pool[0].score, undefined);
  assert.throws(() => run([e], []));
});
