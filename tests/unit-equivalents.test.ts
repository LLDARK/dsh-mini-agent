/**
 * 金额单位等价补注：不改数字、不改推理，只补一条等价表述。
 */
import assert from "node:assert/strict";
import test from "node:test";

import { addUnitEquivalents, cleanAnswer } from "../src/core/bench/results";

test("千美元 → 补万美元等价", () => {
  const out = addUnitEquivalents("上市开支 5,733 千美元。");
  assert.match(out, /5,733 千美元（573\.3 万美元）/);
  assert.match(out, /^上市开支 5,733 千美元/, "原数字必须保持原样");
});

test("万美元 → 补千美元等价", () => {
  const out = addUnitEquivalents("上市开支 573.3 万美元。");
  assert.match(out, /573\.3 万美元（5,733 千美元）/);
});

test("百万 → 亿", () => {
  const out = addUnitEquivalents("净亏损 253.9 百万美元。");
  assert.match(out, /253\.9 百万美元（2\.539 亿美元）/);
});

test("已有等价表述时不重复补", () => {
  const text = "上市开支 5,733 千美元（573.3 万美元）。";
  const out = addUnitEquivalents(text);
  assert.equal(out, text);
});

test("紧跟括号的已补注不再重复", () => {
  const out = addUnitEquivalents("5,733 千美元（约 573.3 万美元）");
  assert.equal((out.match(/573\.3 万美元/g) ?? []).length, 1);
});

test("无货币单位不触发，普通数字不被改写", () => {
  assert.equal(addUnitEquivalents("回答 21,477 个问题。"), "回答 21,477 个问题。");
  assert.equal(addUnitEquivalents("年份 2024 年，编号 1714。"), "年份 2024 年，编号 1714。");
});

test("cleanAnswer 会带上等价补注，且不动原数字", () => {
  const out = cleanAnswer("答案：上市开支 5,733 千美元。");
  assert.match(out, /5,733 千美元（573\.3 万美元）/);
  assert.doesNotMatch(out, /^答案：/);
});

test("港元等其它币种同样适用", () => {
  const out = addUnitEquivalents("募资 1,200 万港元。");
  assert.match(out, /1,200 万港元（12,000 千港元）/);
});