/**
 * 孤儿工具调用回归测试。
 *
 * 缺陷：`assistant.message`（含 tool_calls）已经写进事件流，但对应 `tool.result`
 * 因为执行期异常 / 取消 / 内部错误没能写进去，事件流就留下「有 call 无 result」。
 * 回放时这种历史会被严格提供商直接 400，宽松提供商则会让模型虚构工具结果。
 *
 * 这里覆盖四条失败路径 + 正常路径的幂等性，并统一断言两条不变式：
 *   1. 任何写过的 tool_call 都有且只有一个对应 tool.result；
 *   2. 把事件流投影回消息后，不存在悬空的 tool_calls。
 */
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { AgentLoop } from "../src/core/agent-loop";
import { ScriptedProvider, callTool, say } from "../src/core/llm/scripted";
import { Session } from "../src/core/session";
import { findDanglingToolCalls } from "../src/core/session/repair";
import { projectEvents } from "../src/core/session/surface";
import { ToolRegistry } from "../src/core/tools/registry";
import type { LlmReply, Tool, ToolResult } from "../src/core/types";

function makeWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), "harness-orphan-"));
  writeFileSync(join(dir, "data.txt"), "第一行\n", "utf8");
  return dir;
}

/** 只注册一个测试工具的最小注册表。 */
function registryWith(tool: Tool): ToolRegistry {
  return new ToolRegistry({ defaultTimeoutMs: 2_000 }).register(tool);
}

function fakeTool(name: string, run: Tool["run"]): Tool {
  return {
    schema: {
      name,
      description: "测试用工具",
      parameters: { type: "object", properties: {}, additionalProperties: false },
    },
    run,
  };
}

/** 不变式 1：没有「有 call 无 result」。 */
function assertNoOrphans(session: Session, label: string): void {
  const dangling = findDanglingToolCalls(session.all);
  assert.deepEqual(
    dangling,
    [],
    `${label}：事件流里不应存在孤儿 tool_call，实际 ${JSON.stringify(dangling)}`,
  );
}

/** 不变式 2：回放成消息后，每个 tool_call_id 都恰好对应一条 tool 消息。 */
function assertReplayValid(session: Session, label: string): void {
  const { messages } = projectEvents(session.all);
  const answered = new Map<string, number>();
  for (const message of messages) {
    if (message.role !== "tool" || !message.tool_call_id) continue;
    answered.set(message.tool_call_id, (answered.get(message.tool_call_id) ?? 0) + 1);
  }
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    for (const call of message.tool_calls ?? []) {
      const count = answered.get(call.id) ?? 0;
      assert.equal(count, 1, `${label}：${call.id} 应恰好有一条 tool 消息，实际 ${count}`);
    }
  }
}

test("孤儿兜底：工具同步抛错 → 只有一条失败 result，且与 call 关联", async () => {
  const workspace = makeWorkspace();
  const session = Session.open({ dir: join(workspace, ".harness", "sessions"), workspace });
  const registry = registryWith(
    fakeTool("boom_sync", () => {
      throw new Error("同步爆炸");
    }),
  );
  const provider = new ScriptedProvider([callTool("call_sync", "boom_sync", {}), say("收到失败，收尾。")]);

  const loop = new AgentLoop({ provider, registry, session, workspace, maxTurns: 3 });
  await loop.run("调用会抛错的工具");

  const results = session.filter("tool.result").filter((e) => e.callId === "call_sync");
  assert.equal(results.length, 1, "每个 call 只能有一条 result");
  assert.equal(results[0]!.ok, false, "失败路径不能伪造成功");
  assert.equal(results[0]!.name, "boom_sync", "result 必须带上工具名");
  assert.match(results[0]!.content, /同步爆炸/, "失败原因要能定位");
  assertNoOrphans(session, "同步抛错");
  assertReplayValid(session, "同步抛错");
});

test("孤儿兜底：工具返回 rejected Promise → 只有一条失败 result", async () => {
  const workspace = makeWorkspace();
  const session = Session.open({ dir: join(workspace, ".harness", "sessions"), workspace });
  const registry = registryWith(
    fakeTool("boom_async", async () => {
      throw new Error("异步拒绝");
    }),
  );
  const provider = new ScriptedProvider([callTool("call_async", "boom_async", {}), say("收到失败，收尾。")]);

  const loop = new AgentLoop({ provider, registry, session, workspace, maxTurns: 3 });
  await loop.run("调用会异步失败的具");

  const results = session.filter("tool.result").filter((e) => e.callId === "call_async");
  assert.equal(results.length, 1);
  assert.equal(results[0]!.ok, false);
  assert.match(results[0]!.content, /异步拒绝/);
  assertNoOrphans(session, "rejected Promise");
  assertReplayValid(session, "rejected Promise");
});

test("孤儿兜底：执行层内部异常（逃出 ToolRegistry）→ 就地补失败 result", async () => {
  const workspace = makeWorkspace();
  const session = Session.open({ dir: join(workspace, ".harness", "sessions"), workspace });
  const registry = registryWith(fakeTool("ok_tool", async () => ({ ok: true, content: "fine" })));
  // 模拟「调度器内部故障」：execute 本身抛错，异常会逃出统一执行层
  (registry as unknown as { execute: unknown }).execute = async () => {
    throw new TypeError("调度器内部故障");
  };
  const provider = new ScriptedProvider([callTool("call_inner", "ok_tool", {}), say("收尾。")]);

  const loop = new AgentLoop({ provider, registry, session, workspace, maxTurns: 3 });
  const result = await loop.run("触发调度器内部异常");

  const results = session.filter("tool.result").filter((e) => e.callId === "call_inner");
  assert.equal(results.length, 1, "call 已写入就必须有 result");
  assert.equal(results[0]!.ok, false);
  assert.match(results[0]!.content, /tool-error/);
  assert.match(results[0]!.content, /类型|TypeError|调度器内部故障/);
  assert.match(results[0]!.content, /call_inner/, "失败结果要能反查到 call id");
  assertNoOrphans(session, "执行层内部异常");
  assertReplayValid(session, "执行层内部异常");
  assert.ok(result.turns >= 1);
});

test("孤儿兜底：tool/call 写入后、result 写入前抛异常 → 异常路径补 result", async () => {
  const workspace = makeWorkspace();
  const session = Session.open({ dir: join(workspace, ".harness", "sessions"), workspace });
  const registry = registryWith(fakeTool("never_runs", async () => ({ ok: true, content: "不该跑到这里" })));

  // 在「assistant 消息已写入、工具还没执行」之间抛错：这是最典型的孤儿窗口
  let thrown = false;
  const log = (line: string): void => {
    if (!thrown && line.includes("assistant:")) {
      thrown = true;
      throw new Error("日志回调炸了");
    }
  };
  const reply: LlmReply = {
    text: "我先读文件",
    toolCalls: [{ id: "call_window", name: "never_runs", arguments: "{}" }],
  };
  const provider = new ScriptedProvider([reply, say("收尾。")]);

  const loop = new AgentLoop({ provider, registry, session, workspace, maxTurns: 3, log });
  const result = await loop.run("触发窗口期异常");

  const results = session.filter("tool.result").filter((e) => e.callId === "call_window");
  assert.equal(results.length, 1, "窗口期异常也必须补一条 result");
  assert.equal(results[0]!.ok, false, "补写的是失败结果，不是成功占位");
  assert.equal(results[0]!.name, "never_runs");
  assert.match(results[0]!.content, /\[error\]/, "内容要标明是异常兜底");
  assert.match(results[0]!.content, /call_window/, "内容要保留 call id");
  // 异常后还会补一轮「只用已有信息作答」的收尾：脚本里第二步能正常回答，
  // 所以这次运行对外仍算完成——但事件流里必须已经补上失败 result。
  assert.ok(result.text.length > 0, "异常兜底后仍应给出答案");
  assert.equal(session.filter("turn.end").length, 1, "一个回合只能有一条 turn.end");
  assertNoOrphans(session, "窗口期异常");
  assertReplayValid(session, "窗口期异常");
});

test("孤儿兜底：模型在工具完成后抛错 → 不重复写 result", async () => {
  const workspace = makeWorkspace();
  const session = Session.open({ dir: join(workspace, ".harness", "sessions"), workspace });
  const registry = registryWith(fakeTool("ok_once", async () => ({ ok: true, content: "执行成功" })));
  // 只有一步脚本：第二轮 chat 会抛「脚本已用尽」，走异常兜底路径
  const provider = new ScriptedProvider([callTool("call_done", "ok_once", {})]);

  const loop = new AgentLoop({ provider, registry, session, workspace, maxTurns: 3 });
  const result = await loop.run("工具成功后模型调用失败");

  const results = session.filter("tool.result").filter((e) => e.callId === "call_done");
  assert.equal(results.length, 1, "正常完成的调用不能被兜底再补一条");
  assert.equal(results[0]!.ok, true, "真实结果不能被失败占位覆盖");
  assert.match(results[0]!.content, /执行成功/);
  assert.equal(result.reason, "error");
  assertNoOrphans(session, "模型调用失败");
  assertReplayValid(session, "模型调用失败");
});

test("观测：日志回调抛错被吞掉时会计数，而不是完全静默", async () => {
  const workspace = makeWorkspace();
  const session = Session.open({ dir: join(workspace, ".harness", "sessions"), workspace });
  const registry = registryWith(fakeTool("never_runs2", async () => ({ ok: true, content: "不该跑到这里" })));
  // 只在「工具执行」相关的日志上抛错：这样 assistant.tool_calls 已写入、
  // 工具还没来得及执行，正好落进 failCall + safeLog 这条降级路径
  const log = (line: string): void => {
    if (line.includes("[tool]")) throw new Error("界面回调炸了");
  };
  const provider = new ScriptedProvider([callTool("call_silent", "never_runs2", {}), say("收尾。")]);

  const loop = new AgentLoop({ provider, registry, session, workspace, maxTurns: 2, log });
  await loop.run("日志在工具阶段抛错");

  assert.ok(loop.droppedLogCount > 0, "被吞掉的日志异常必须可观测");
  // 兜底行为不受影响：调用照样被补成失败结果
  const results = session.filter("tool.result").filter((e) => e.callId === "call_silent");
  assert.equal(results.length, 1);
  assert.equal(results[0]!.ok, false);
  assertNoOrphans(session, "日志静默降级");
  assertReplayValid(session, "日志静默降级");
});

test("热路径扫描边界：本轮之外的悬空调用不会被热路径重复处理", async () => {
  const workspace = makeWorkspace();
  const session = Session.open({ dir: join(workspace, ".harness", "sessions"), workspace });
  // 手动种一条「上一轮遗留下来的」悬空调用
  session.append({ type: "user.message", text: "上一轮" });
  session.append({
    type: "assistant.message",
    text: "",
    toolCalls: [{ id: "call_old", name: "ghost", arguments: "{}" }],
  });
  const registry = registryWith(fakeTool("ok_tool2", async () => ({ ok: true, content: "fine" })));
  const provider = new ScriptedProvider([callTool("call_new", "ok_tool2", {}), say("完成。")]);

  const loop = new AgentLoop({ provider, registry, session, workspace, maxTurns: 3 });
  await loop.run("本轮正常完成");

  // 旧孤儿由「每轮开头 repairIfNeeded」收敛，新调用只有一条真实结果，两者都不重复
  const oldResults = session.filter("tool.result").filter((e) => e.callId === "call_old");
  const newResults = session.filter("tool.result").filter((e) => e.callId === "call_new");
  assert.equal(oldResults.length, 1, "历史悬空调用应被补齐且只有一条");
  assert.equal(newResults.length, 1, "本轮调用只有一条结果");
  assertNoOrphans(session, "边界扫描");
  assertReplayValid(session, "边界扫描");
});

test("正常路径：多工具调用各自恰好一条 result，不重复", async () => {
  const workspace = makeWorkspace();
  const session = Session.open({ dir: join(workspace, ".harness", "sessions"), workspace });
  const registry = registryWith(
    fakeTool("echo", async (_args, ctx): Promise<ToolResult> => ({ ok: true, content: `done:${ctx.workspace.length > 0}` })),
  );
  const reply: LlmReply = {
    text: "",
    toolCalls: [
      { id: "call_a", name: "echo", arguments: "{}" },
      { id: "call_b", name: "echo", arguments: "{\"n\":2}" },
    ],
  };
  const provider = new ScriptedProvider([reply, say("全部完成。")]);

  const loop = new AgentLoop({ provider, registry, session, workspace, maxTurns: 3 });
  const result = await loop.run("并发调用两次");

  assert.equal(result.reason, "completed");
  const results = session.filter("tool.result");
  assert.equal(results.length, 2, "两次调用各一条 result");
  assert.deepEqual(
    results.map((e) => e.callId).sort(),
    ["call_a", "call_b"],
  );
  assert.ok(results.every((e) => e.ok));
  assertNoOrphans(session, "正常路径");
  assertReplayValid(session, "正常路径");
});