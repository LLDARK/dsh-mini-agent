/**
 * 时效核对：题目要「截至某日」，答案却用更早的数据日期时要打回一次。
 */
import assert from "node:assert/strict";
import test from "node:test";

import { parseDataDate, parseDateIn, staleDataDate } from "../src/core/agent-loop";

const GOAL = "截止到 2026年12月9日，知乎大V赵泠共计回答多少个问题？";

test("从题面解析目标日期", () => {
  assert.equal(parseDateIn(GOAL)?.iso, "2026-12-09");
  assert.equal(parseDateIn("截至 2026-12-09 的数据")?.iso, "2026-12-09");
  assert.equal(parseDateIn("2026年12月的统计")?.iso, "2026-12-31", "只有年月时取月末");
  assert.equal(parseDateIn("随便问问"), undefined);
});

test("只认带数据标记的日期，不把发布日期当数据日期", () => {
  assert.equal(parseDataDate("20,396 个（截至 2026-08-19 的全量回答数据）")?.iso, "2026-08-19");
  assert.equal(parseDataDate("据封面新闻 2026-10-23 报道") , undefined, "发布日期不算数据日期");
  assert.equal(parseDataDate("回答 21,477 个"), undefined);
});

test("数据日期明显落后 → 触发（Q3 那次 20,396 的场景）", () => {
  const stale = staleDataDate(GOAL, "20,396 个回答（截至 2026-08-19 的全量回答数据）");
  assert.ok(stale, "应判定为过期");
  assert.equal(stale!.dataDate, "2026-08-19");
  assert.equal(stale!.target, "2026-12-09");
  assert.ok(stale!.days > 30, `应超过 30 天，实际 ${stale!.days}`);
});

test("数据日期接近题目要求 → 不触发", () => {
  assert.equal(staleDataDate(GOAL, "21,477 个回答（截至 2026-12-09 的主页计数）"), undefined);
  assert.equal(staleDataDate(GOAL, "21,477 个回答（截至 2026-11-20 的统计）"), undefined);
});

test("题面没有日期 → 不触发", () => {
  assert.equal(staleDataDate("赵泠回答了多少问题？", "20,396 个（截至 2026-08-19 的数据）"), undefined);
});

test("答案只有发布日期、没有数据日期 → 不触发（避免误伤）", () => {
  assert.equal(staleDataDate(GOAL, "据封面新闻 2026-10-23 报道，她回答了 21,477 个问题"), undefined);
});
test("答案用的是比题目更新的实时值 → 也要打回（Q3 21,542 的场景）", () => {
  const stale = staleDataDate(GOAL, "21,542 个（截至 2026-12-17 的主页计数）");
  assert.ok(stale, "用实时值回答历史日期题应被判定");
  assert.ok(stale!.days < 0, `days 应为负（数据更新），实际 ${stale!.days}`);
  assert.equal(stale!.dataDate, "2026-12-17");
});

test("差距在 3 天以内不干扰", () => {
  assert.equal(staleDataDate(GOAL, "21,477 个（截至 2026-12-11 的统计）"), undefined);
});
