/**
 * 交互模式与跑分模式的取证规则必须同源（prompt-rules.ts）。
 */
import assert from "node:assert/strict";
import test from "node:test";

import { buildBenchPrompt } from "../src/core/bench/prompt";
import { buildSystemPrompt } from "../src/core/system-prompt";

const SHARED = ["证据分级", "本人主页", "先给来源定性", "带引号的原话", "溯源类问题", "数字口径"];

function interactive(): string {
  return buildSystemPrompt({ workspace: "C:/w", tools: [], maxTurns: 20, model: "m" });
}

function bench(): string {
  return buildBenchPrompt({ workspace: "C:/w", tools: [], maxTurns: 20, model: "m", searchBudget: 16 });
}

test("两种模式的提示词都包含同一套取证规则", () => {
  for (const marker of SHARED) {
    assert.equal(interactive().includes(marker), true, `交互模式缺少：${marker}`);
    assert.equal(bench().includes(marker), true, `跑分模式缺少：${marker}`);
  }
});

test("默认轮数为 20", () => {
  assert.match(interactive(), /最多有 20 轮/);
  assert.match(bench(), /最多 20 轮/);
});

test("跑分模式仍保留答案格式约束，交互模式不加", () => {
  assert.match(bench(), /可以详细、可以附来源链接/);
  assert.doesNotMatch(interactive(), /可以详细、可以附来源链接/);
});