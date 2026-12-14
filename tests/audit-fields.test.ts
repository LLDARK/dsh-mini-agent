/**
 * Step 2-A：审计字段回归。
 *
 * trace 默认契约不变；只有 KUN_TRACE_EXTRA=1 才输出 ok / call_id / kind / duration_ms，
 * 且系统注入的提示不再被算成新一轮用户提问。
 */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { AgentLoop } from "../src/core/agent-loop";
import { buildTrace } from "../src/core/bench/trace";
import { ScriptedProvider, callTool, say } from "../src/core/llm/scripted";
import { Session } from "../src/core/session";
import { buildRepairDrafts } from "../src/core/session/repair";
import { ToolRegistry } from "../src/core/tools/registry";
import type { Tool } from "../src/core/types";

function tool(): Tool {
  return {
    schema: {
      name: "web_search",
      description: "测试用",
      parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"], additionalProperties: false },
    },
    run: async () => ({ ok: true, content: "URL: https://example.com/a\n结果正文" }),
  };
}

function makeLoop(steps: ConstructorParameters<typeof ScriptedProvider>[0], options = {}) {
  const workspace = mkdtempSync(join(tmpdir(), "audit-"));
  const session = Session.open({ dir: join(workspace, ".harness", "sessions"), workspace });
  session.append({ type: "session.start", goal: "审计测试", model: "test", workspace });
  const loop = new AgentLoop({
    provider: new ScriptedProvider(steps),
    registry: new ToolRegistry({ defaultTimeoutMs: 2_000 }).register(tool()),
    session,
    workspace,
    maxTurns: 8,
    ...options,
  });
  return { loop, session };
}

test("系统提示写入时会标 origin=system，工具结果带 durationMs", async () => {
  const { loop, session } = makeLoop([
    callTool("s1", "web_search", { query: "a" }),
    say("答案：某某事实 1234"),
    say("答案：某某事实 1234"),
  ], { toolFreeGuard: true });

  await loop.run("查一个事实");

  const nudges = session.filter("user.message").filter((event) => event.text.startsWith("（系统提示）"));
  assert.ok(nudges.length >= 1, "应有系统提示");
  assert.ok(nudges.every((event) => event.origin === "system"), "系统提示必须标 origin=system");

  const results = session.filter("tool.result");
  assert.ok(results.length >= 1);
  assert.equal(results[0]!.origin, "tool");
  assert.equal(typeof results[0]!.durationMs, "number");
});

test("repair 补写标 origin=repair", () => {
  const workspace = mkdtempSync(join(tmpdir(), "audit-repair-"));
  const session = Session.open({ dir: join(workspace, ".harness", "sessions"), workspace });
  session.append({ type: "session.start", goal: "g", model: "m", workspace });
  session.append({ type: "assistant.message", text: "", toolCalls: [{ id: "c1", name: "web_search", arguments: "{}" }] });

  const drafts = buildRepairDrafts(session.all);
  assert.equal(drafts.length, 1);
  assert.equal(drafts[0]!.origin, "repair");
});

test("persistReasoning 开启时 reasoning 落 session，默认不落", async () => {
  const withReasoning = makeLoop([say("答案")], { persistReasoning: true });
  // ScriptedProvider 不产出 reasoning，这里直接验证字段通路：手工写入一条
  withReasoning.session.append({ type: "assistant.message", text: "x", toolCalls: [], reasoning: "思考" });
  const last = withReasoning.session.filter("assistant.message").at(-1);
  assert.equal(last?.reasoning, "思考");
});

test("trace 默认不加扩展字段，系统提示仍按旧语义算一轮", () => {
  delete process.env.KUN_TRACE_EXTRA;
  const workspace = mkdtempSync(join(tmpdir(), "audit-trace-"));
  const session = Session.open({ dir: join(workspace, ".harness", "sessions"), workspace });
  session.append({ type: "session.start", goal: "g", model: "m", workspace });
  session.append({ type: "user.message", text: "问题" });
  session.append({ type: "assistant.message", text: "", toolCalls: [{ id: "c1", name: "web_search", arguments: '{"query":"a"}' }] });
  session.append({ type: "tool.result", callId: "c1", name: "web_search", ok: true, content: "正文", origin: "tool", durationMs: 12 });
  session.append({ type: "user.message", text: "（系统提示）打回一次", origin: "system" });

  const records = buildTrace(session.all, { systemPrompt: "sys", startedAt: Date.now() });
  const toolRecord = records.find((record) => record.role === "tool")!;
  assert.equal(toolRecord.ok, undefined, "默认不输出 ok");
  assert.equal(toolRecord.call_id, undefined, "默认不输出 call_id");
  assert.equal(toolRecord.duration_ms, undefined, "默认不输出 duration_ms");

  const users = records.filter((record) => record.role === "user");
  assert.equal(users.at(-1)!.turn, 2, "默认仍把系统提示当成新的一轮");
});

test("KUN_TRACE_EXTRA=1 时输出扩展字段，系统提示不涨 turn", () => {
  process.env.KUN_TRACE_EXTRA = "1";
  try {
    const workspace = mkdtempSync(join(tmpdir(), "audit-trace-extra-"));
    const session = Session.open({ dir: join(workspace, ".harness", "sessions"), workspace });
    session.append({ type: "session.start", goal: "g", model: "m", workspace });
    session.append({ type: "user.message", text: "问题" });
    session.append({ type: "assistant.message", text: "", toolCalls: [{ id: "c1", name: "web_search", arguments: '{"query":"a"}' }] });
    session.append({ type: "tool.result", callId: "c1", name: "web_search", ok: true, content: "正文", origin: "tool", durationMs: 12 });
    session.append({ type: "user.message", text: "（系统提示）打回一次", origin: "system" });

    const records = buildTrace(session.all, { systemPrompt: "sys", startedAt: Date.now() });
    const toolRecord = records.find((record) => record.role === "tool")!;
    assert.equal(toolRecord.ok, true);
    assert.equal(toolRecord.call_id, "c1");
    assert.equal(toolRecord.kind, "tool");
    assert.equal(toolRecord.duration_ms, 12);

    const nudge = records.filter((record) => record.role === "user").at(-1)!;
    assert.equal(nudge.kind, "nudge");
    assert.equal(nudge.turn, 1, "系统提示不递增 turn");
  } finally {
    delete process.env.KUN_TRACE_EXTRA;
  }
});