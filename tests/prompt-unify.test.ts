/**
 * 交互模式与跑分模式的取证规则必须同源（prompt-rules.ts）。
 */
import assert from "node:assert/strict";
import test from "node:test";

import { buildBenchPrompt } from "../src/core/bench/prompt";
import { buildSystemPrompt } from "../src/core/system-prompt";

const SHARED = ["证据分级", "本人主页", "先给来源定性", "带引号的原话", "溯源类任务", "数字口径"];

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
  assert.match(interactive(), /最多 20 轮/);
  assert.match(bench(), /最多 20 轮/);
});

test("两种模式共用同一套工作流程与交付格式（交互模式只多「交互模式补充」）", () => {
  for (const text of [bench(), interactive()]) {
    assert.match(text, /## 工作流程/);
    assert.match(text, /## 交付格式/);
    assert.match(text, /可以详细、可以附来源链接/);
  }
  assert.match(interactive(), /## 交互模式补充/);
  assert.doesNotMatch(bench(), /## 交互模式补充/);
});