/**
 * 零工具事实答案门禁（P0）：一次检索都没做却给出事实结论，等于凭记忆作答。
 *
 * 现场：Q2 那次 0 次工具、1.6 秒、答案全对，但 5 个关键事实在证据里 0 次出现。
 * 答案对不等于过程对——这里把「没有过程」变成可拦截的硬条件。
 */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { AgentLoop, looksLikeFactualAnswer } from "../src/core/agent-loop";
import { ScriptedProvider, callTool, say } from "../src/core/llm/scripted";
import { Session } from "../src/core/session";
import { ToolRegistry } from "../src/core/tools/registry";
import type { Tool } from "../src/core/types";

const NUDGE_MARK = "你本次没有调用任何检索工具";

function makeLoop(steps: ConstructorParameters<typeof ScriptedProvider>[0], options: { toolFreeGuard?: boolean; rejectGiveUp?: boolean } = {}) {
  const workspace = mkdtempSync(join(tmpdir(), "toolfree-"));
  const session = Session.open({ dir: join(workspace, ".harness", "sessions"), workspace });
  const search: Tool = {
    schema: {
      name: "web_search",
      description: "测试用",
      parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"], additionalProperties: false },
    },
    run: async () => ({ ok: true, content: "检索结果：ronna 对应 10^27。" }),
  };
  const loop = new AgentLoop({
    provider: new ScriptedProvider(steps),
    registry: new ToolRegistry({ defaultTimeoutMs: 2_000 }).register(search),
    session,
    workspace,
    maxTurns: 8,
    ...options,
  });
  return { loop, session };
}

function nudges(session: Session): string[] {
  return session
    .filter("user.message")
    .map((event) => event.text)
    .filter((text) => text.includes(NUDGE_MARK));
}

test("0 工具事实答案会被打回一次", async () => {
  const { loop, session } = makeLoop(
    [say("10^27 对应 ronna，符号 R。"), callTool("s1", "web_search", { query: "SI 词头" }), say("10^27 对应 ronna，符号 R。")],
    { toolFreeGuard: true },
  );
  const result = await loop.run("10^27 对应哪个词头");

  assert.equal(nudges(session).length, 1, "应打回一次");
  assert.ok(result.toolCalls >= 1, "打回后应至少调用一次工具");
  assert.doesNotMatch(result.text, /未经检索/);
});

test("第二次仍 0 工具：放行但标注「未经检索」", async () => {
  const { loop, session } = makeLoop(
    [say("10^27 对应 ronna，符号 R。"), say("10^27 对应 ronna，符号 R。")],
    { toolFreeGuard: true },
  );
  const result = await loop.run("10^27 对应哪个词头");

  assert.equal(nudges(session).length, 1, "只打回一次");
  assert.equal(result.toolCalls, 0);
  assert.match(result.text, /未经检索/, "放行时必须带标注");
});

test("已经调用过工具则不触发", async () => {
  const { loop, session } = makeLoop(
    [callTool("s1", "web_search", { query: "SI 词头" }), say("10^27 对应 ronna。")],
    { toolFreeGuard: true },
  );
  const result = await loop.run("10^27 对应哪个词头");
  assert.equal(nudges(session).length, 0);
  assert.doesNotMatch(result.text, /未经检索/);
});

test("纯计算/纯数字答案不误伤", async () => {
  const { loop, session } = makeLoop([say("1 + 1 = 2")], { toolFreeGuard: true });
  const result = await loop.run("1+1 等于几");
  assert.equal(nudges(session).length, 0, "纯算式不该被要求检索");
  assert.equal(result.text, "1 + 1 = 2");
});

test("显式关闭 toolFreeGuard（旧交互口径）时不触发", async () => {
  const { loop, session } = makeLoop([say("10^27 对应 ronna，符号 R。")]);
  const result = await loop.run("10^27 对应哪个词头");
  assert.equal(nudges(session).length, 0);
  assert.doesNotMatch(result.text, /未经检索/);
});

test("与 rejectGiveUp 同轮互斥（零工具优先）", async () => {
  const { loop, session } = makeLoop(
    [
      say("没找到，但可能是 ronna，对应 10^27。"),
      say("10^27 对应 ronna。"),
      callTool("s1", "web_search", { query: "x" }),
      say("10^27 对应 ronna。"),
    ],
    { toolFreeGuard: true, rejectGiveUp: true },
  );
  await loop.run("10^27 对应哪个词头");

  const texts = session.filter("user.message").map((event) => event.text);
  const firstNudge = texts.findIndex((text) => text.startsWith("（系统"));
  assert.ok(firstNudge > 0);
  assert.match(texts[firstNudge]!, /没有调用任何检索工具/, "零工具门禁应优先于放弃性答复");
  assert.ok(
    !texts.some((text) => text.includes("这个答复等于放弃")),
    "同一轮不能叠加两条打回",
  );
});

test("事实型答案判定：书名号/拉丁词/长数字/引号才算", () => {
  assert.equal(looksLikeFactualAnswer("《考工记》"), true);
  assert.equal(looksLikeFactualAnswer("ronna 对应 10^27"), true);
  assert.equal(looksLikeFactualAnswer("21,477 个回答"), true);
  assert.equal(looksLikeFactualAnswer("「喝大水 练薄肌」这套说法"), true);
  assert.equal(looksLikeFactualAnswer("42"), false);
  assert.equal(looksLikeFactualAnswer("1 + 1 = 2"), false);
});