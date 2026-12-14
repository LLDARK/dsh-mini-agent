/**
 * LoopGuard × 上下文压缩 的「重读死锁」回归测试。
 *
 * 缺陷：压缩把工具结果丢出上下文后，模型必须重读；但 LoopGuard 只按「同名 + 同参」
 * 累计次数，把这种合理重读当成原地打转拦掉，模型于是换路径写法绕行，每换一次烧一轮，
 * 最终轮数耗尽、任务失败。
 *
 * 修复：压缩发生后，只遗忘「结果确实已不在上下文里」的签名（整个计数归零），
 * 并把拦截文案改成可操作指引。
 */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { AgentLoop } from "../src/core/agent-loop";
import { ScriptedProvider, callTool, say } from "../src/core/llm/scripted";
import { Session } from "../src/core/session";
import { LoopGuard } from "../src/core/session/tool-history";
import { ToolRegistry } from "../src/core/tools/registry";
import type { Tool, ToolCall } from "../src/core/types";

function makeWorkspace(): string {
  return mkdtempSync(join(tmpdir(), "harness-loopguard-"));
}

/** 每次都返回一大段正文，用来把上下文预算撑爆、稳定触发压缩。 */
function bigTool(name: string): Tool {
  return {
    schema: {
      name,
      description: "测试用：返回超长正文",
      parameters: {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"],
        additionalProperties: false,
      },
    },
    run: async () => ({ ok: true, content: "文件正文".repeat(1000) }),
  };
}

function registryWith(tool: Tool): ToolRegistry {
  return new ToolRegistry({ defaultTimeoutMs: 2_000 }).register(tool);
}

const sameArgs = { path: "src/core/session/a.ts" };

function call(id: string): ToolCall {
  return { id, name: "read_file", arguments: JSON.stringify(sameArgs) };
}

test("压缩丢弃结果后，同参重读不再被 LoopGuard 误拦", async () => {
  const workspace = makeWorkspace();
  const session = Session.open({ dir: join(workspace, ".harness", "sessions"), workspace });
  const registry = registryWith(bigTool("read_big"));
  const provider = new ScriptedProvider([
    callTool("c1", "read_big", sameArgs),
    callTool("c2", "read_big", sameArgs),
    callTool("c3", "read_big", sameArgs),
    say("三次都读到了，开始总结。"),
  ]);

  const loop = new AgentLoop({
    provider,
    registry,
    session,
    workspace,
    maxTurns: 8,
    // 极小预算：每次工具结果都会在下一轮被压缩丢掉
    maxInputTokens: 300,
    keepRecentMessages: 2,
  });

  const result = await loop.run("依次读文件并总结");

  assert.ok(session.filter("context.compacted").length > 0, "这个用例必须真的触发压缩");
  const results = session.filter("tool.result");
  const blocked = results.filter((event) => /loop-guard/.test(event.content));
  assert.equal(blocked.length, 0, `压缩后的重读被误拦了：${JSON.stringify(blocked.map((b) => b.content))}`);
  assert.equal(results.length, 3, "三次调用都应真正执行");
  assert.ok(results.every((event) => event.ok), "三次都应是成功结果");
  // 文案一致性：拦截消息承诺「压缩后首次会放行」，这里正好验证放行确实发生了
  assert.equal(result.toolCalls, 3);
});

test("没有压缩时，同参第 3 次调用仍然会被拦", async () => {
  const workspace = makeWorkspace();
  const session = Session.open({ dir: join(workspace, ".harness", "sessions"), workspace });
  const registry = registryWith(bigTool("read_big"));
  const provider = new ScriptedProvider([
    callTool("c1", "read_big", sameArgs),
    callTool("c2", "read_big", sameArgs),
    callTool("c3", "read_big", sameArgs),
    say("放弃。"),
  ]);

  const loop = new AgentLoop({
    provider,
    registry,
    session,
    workspace,
    maxTurns: 8,
    maxInputTokens: 200_000, // 不会压缩
    keepRecentMessages: 30,
  });

  await loop.run("读同一个文件三次");

  assert.equal(session.filter("context.compacted").length, 0, "不该触发压缩");
  const results = session.filter("tool.result").filter((event) => event.name === "read_big");
  assert.equal(results.length, 3);
  assert.ok(results[0]!.ok && results[1]!.ok, "前两次应放行");
  assert.equal(results[2]!.ok, false, "第 3 次应被拦");
  assert.match(results[2]!.content, /loop-guard/);
});

test("拦截文案包含次数与可操作指引", async () => {
  const workspace = makeWorkspace();
  const session = Session.open({ dir: join(workspace, ".harness", "sessions"), workspace });
  const registry = registryWith(bigTool("read_big"));
  const provider = new ScriptedProvider([
    callTool("c1", "read_big", sameArgs),
    callTool("c2", "read_big", sameArgs),
    callTool("c3", "read_big", sameArgs),
    say("放弃。"),
  ]);

  const loop = new AgentLoop({
    provider,
    registry,
    session,
    workspace,
    maxTurns: 8,
    maxInputTokens: 200_000,
    keepRecentMessages: 30,
  });
  await loop.run("读同一个文件三次");

  const blocked = session.filter("tool.result").find((event) => /loop-guard/.test(event.content));
  assert.ok(blocked, "应有被拦的那条结果");
  const content = blocked!.content;
  assert.match(content, /3 次/, "要告诉模型这是第几次");
  assert.match(content, /压缩/, "要说明重读可能因压缩而合理");
  assert.match(content, /换路径/, "要明确劝阻换路径写法绕行");
  assert.match(content, /基于已有信息/, "要给出可执行的出路");
  assert.equal(blocked!.ok, false, "拦截必须表现为失败结果，不能伪装成功");
});

test("forgetDropped 删除整条计数：之后可再调用 2 次，第 3 次重新熔断", () => {
  const guard = new LoopGuard(3);
  assert.equal(guard.observe(call("1")), false);
  assert.equal(guard.observe(call("2")), false);
  assert.equal(guard.countOf(call("x")), 2, "计数应是 2");

  const removed = guard.forgetDropped(new Set());
  assert.equal(removed, 1, "应清掉这一个签名");
  assert.equal(guard.countOf(call("x")), 0, "是删除整条计数，不是减 1");

  assert.equal(guard.observe(call("3")), false, "清空后第 1 次放行");
  assert.equal(guard.observe(call("4")), false, "清空后第 2 次放行");
  assert.equal(guard.observe(call("5")), true, "清空后第 3 次重新熔断");
});

test("present 为空集时清空所有签名（极小预算下接受熔断失效）", () => {
  const guard = new LoopGuard(3);
  const a: ToolCall = { id: "a1", name: "read_file", arguments: '{"path":"a"}' };
  const b: ToolCall = { id: "b1", name: "read_file", arguments: '{"path":"b"}' };
  guard.observe(a);
  guard.observe(b);
  assert.equal(guard.countOf(a), 1);
  assert.equal(guard.countOf(b), 1);

  const removed = guard.forgetDropped(new Set());
  assert.equal(removed, 2, "空集合下所有签名都被清掉");
  assert.equal(guard.countOf(a), 0);
  assert.equal(guard.countOf(b), 0);
  // 这是刻意选择的边界：结果全丢时任何重读都合理，宁可让 maxTurns 兜底，
  // 也不要为了保住熔断而重现「重读被拦」的死锁。
  assert.equal(guard.observe(a), false, "清空后同一签名可以重新开始");
});

test("forgetDropped 只清结果已不在上下文里的签名，其余保留", () => {
  const guard = new LoopGuard(3);
  const a: ToolCall = { id: "a1", name: "read_file", arguments: '{"path":"a"}' };
  const b: ToolCall = { id: "b1", name: "read_file", arguments: '{"path":"b"}' };
  guard.observe(a);
  guard.observe(b);

  // 只有 a 的结果还在上下文里
  const removed = guard.forgetDropped(new Set(["a1"]));
  assert.equal(removed, 1);
  assert.equal(guard.countOf(a), 1, "结果还在的签名必须保留计数");
  assert.equal(guard.countOf(b), 0, "结果被丢的签名被清空");
});