/**
 * 统一工具执行层回归测试：超时、取消、正常路径。
 *
 * 这里用「永不返回、收到 abort 才 reject」的假工具模拟黑洞网络，
 * 不依赖外网，也能验证 timer / abort 监听在结束后不残留。
 */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { AgentLoop } from "../src/core/agent-loop";
import { ScriptedProvider, callTool, say } from "../src/core/llm/scripted";
import { Session } from "../src/core/session";
import { findDanglingToolCalls } from "../src/core/session/repair";
import { fetchPageTool } from "../src/core/tools/fetch-page";
import { ToolRegistry } from "../src/core/tools/registry";
import type { LlmProvider, LlmReply, Tool, ToolResult } from "../src/core/types";

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** 一直挂起，直到收到 abort 才 reject；用于模拟 DNS 卡住 / 黑洞地址。 */
function waitingTool(options: {
  name?: string;
  timeoutMs?: number;
  onStart?: () => void;
  onSignal?: (signal: AbortSignal | undefined) => void;
  onAbort?: () => void;
} = {}): Tool {
  const tool: Tool = {
    schema: {
      name: options.name ?? "wait_forever",
      description: "测试用：一直等待，直到被中断",
      parameters: { type: "object", properties: {}, additionalProperties: false },
    },
    run: (_args, ctx): Promise<ToolResult> => {
      options.onSignal?.(ctx.signal);
      options.onStart?.();
      return new Promise<ToolResult>((_resolve, reject) => {
        if (ctx.signal?.aborted) {
          options.onAbort?.();
          reject(new Error("aborted"));
          return;
        }
        ctx.signal?.addEventListener(
          "abort",
          () => {
            options.onAbort?.();
            reject(new Error("aborted"));
          },
          { once: true },
        );
      });
    },
  };
  return options.timeoutMs === undefined ? tool : { ...tool, timeoutMs: options.timeoutMs };
}

const echoTool: Tool = {
  schema: {
    name: "echo",
    description: "测试用：原样返回 value",
    parameters: {
      type: "object",
      properties: { value: { type: "string" } },
      required: ["value"],
      additionalProperties: false,
    },
  },
  async run(args): Promise<ToolResult> {
    const value = String(args.value ?? "");
    return { ok: true, content: value, meta: { value } };
  },
};

function workspace(): string {
  return mkdtempSync(join(tmpdir(), "harness-tool-exec-"));
}

function newSession(dir: string): Session {
  return Session.open({ dir: join(dir, ".harness", "sessions"), workspace: dir });
}

test("registry：默认超时生效，慢工具返回结构化失败而不是抛异常", async () => {
  const registry = new ToolRegistry({ defaultTimeoutMs: 50 });
  let aborted = false;
  registry.register(waitingTool({ onAbort: () => { aborted = true; } }));

  const started = Date.now();
  const result = await registry.execute("wait_forever", "{}", {
    workspace: workspace(),
    sessionId: "t",
  });
  const elapsed = Date.now() - started;

  assert.equal(result.ok, false);
  assert.match(result.content, /超时/);
  assert.equal(result.meta?.timeout, true);
  assert.equal(result.meta?.timeoutMs, 50);
  assert.equal(aborted, true, "超时后必须 abort 工具的 signal");
  assert.ok(elapsed >= 30, `不应早退：${elapsed}ms`);
  assert.ok(elapsed < 2_000, `应在超时附近返回：${elapsed}ms`);
});

test("registry：Tool.timeoutMs 覆盖默认超时，按工具生效", async () => {
  const registry = new ToolRegistry({ defaultTimeoutMs: 5_000 });
  registry.register(waitingTool({ name: "fast_timeout", timeoutMs: 30 }));

  const started = Date.now();
  const result = await registry.execute("fast_timeout", "{}", {
    workspace: workspace(),
    sessionId: "t",
  });
  const elapsed = Date.now() - started;

  assert.equal(result.ok, false);
  assert.match(result.content, /超时/);
  assert.equal(result.meta?.timeoutMs, 30, "应使用工具自己的 timeoutMs");
  assert.ok(elapsed < 2_000, `按工具覆盖后应立即返回：${elapsed}ms`);
});

test("registry：KUN_TOOL_TIMEOUT_MS 环境变量控制默认超时", async () => {
  const previous = process.env.KUN_TOOL_TIMEOUT_MS;
  process.env.KUN_TOOL_TIMEOUT_MS = "25";
  try {
    const registry = new ToolRegistry();
    registry.register(waitingTool({ name: "env_slow" }));

    const result = await registry.execute("env_slow", "{}", {
      workspace: workspace(),
      sessionId: "t",
    });

    assert.equal(result.ok, false);
    assert.equal(result.meta?.timeoutMs, 25);
  } finally {
    if (previous === undefined) delete process.env.KUN_TOOL_TIMEOUT_MS;
    else process.env.KUN_TOOL_TIMEOUT_MS = previous;
  }
});

test("registry：正常工具结果不受超时/取消逻辑影响", async () => {
  const registry = new ToolRegistry({ defaultTimeoutMs: 1_000 }).register(echoTool);
  const controller = new AbortController();

  const result = await registry.execute("echo", JSON.stringify({ value: "hello" }), {
    workspace: workspace(),
    sessionId: "t",
    signal: controller.signal,
  });

  assert.deepEqual(result, { ok: true, content: "hello", meta: { value: "hello" } });
  assert.equal(controller.signal.aborted, false);
});

test("registry：父 signal 取消正在执行的工具，返回取消结果且工具 signal 已 abort", async () => {
  const registry = new ToolRegistry({ defaultTimeoutMs: 5_000 });
  const started = deferred();
  let observed: AbortSignal | undefined;
  registry.register(
    waitingTool({
      name: "cancellable",
      onStart: started.resolve,
      onSignal: (signal) => { observed = signal; },
    }),
  );

  const controller = new AbortController();
  const execution = registry.execute("cancellable", "{}", {
    workspace: workspace(),
    sessionId: "t",
    signal: controller.signal,
  });

  await started.promise;
  controller.abort("用户按了 Ctrl+C");
  const result = await execution;

  assert.equal(result.ok, false);
  assert.match(result.content, /取消/);
  assert.equal(result.meta?.cancelled, true);
  assert.equal(observed?.aborted, true);
});

test("registry：父 signal 已取消时不再启动工具", async () => {
  const registry = new ToolRegistry({ defaultTimeoutMs: 1_000 });
  let ran = false;
  registry.register(waitingTool({ onStart: () => { ran = true; } }));

  const controller = new AbortController();
  controller.abort();

  const result = await registry.execute("wait_forever", "{}", {
    workspace: workspace(),
    sessionId: "t",
    signal: controller.signal,
  });

  assert.equal(ran, false, "已取消的调用不应进入 tool.run");
  assert.equal(result.ok, false);
  assert.match(result.content, /取消/);
});

test("registry：工具在超时后才 reject，不会产生 unhandled rejection", async () => {
  const registry = new ToolRegistry({ defaultTimeoutMs: 10 });
  registry.register({
    schema: {
      name: "late_failure",
      description: "测试用：超时之后才失败",
      parameters: { type: "object", properties: {}, additionalProperties: false },
    },
    run: () =>
      new Promise<ToolResult>((_resolve, reject) => {
        setTimeout(() => reject(new Error("late failure")), 40);
      }),
  });

  const result = await registry.execute("late_failure", "{}", {
    workspace: workspace(),
    sessionId: "t",
  });
  assert.equal(result.ok, false);
  assert.match(result.content, /超时/);

  // 给迟到 reject 留出触发窗口；若有 unhandledRejection，node:test 会判失败
  await new Promise((resolve) => setTimeout(resolve, 80));
});

test("fetch_page：真实 fetch 接收统一 signal，黑洞响应会在超时内被中断", async () => {
  // 本地起一个「接受连接但永不响应」的服务器，模拟黑洞地址；不依赖外网。
  const server = createServer(() => {
    /* 故意不响应 */
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;

  try {
    // fetch_page 有自己的 15s timeoutMs（会覆盖 registry 默认值）；这里用 60ms 的副本来测「统一 signal 超时」
    const registry = new ToolRegistry({ defaultTimeoutMs: 60 }).register({ ...fetchPageTool, timeoutMs: 60 });
    const started = Date.now();
    const result = await registry.execute(
      "fetch_page",
      JSON.stringify({ url: `http://127.0.0.1:${port}/blackhole` }),
      { workspace: workspace(), sessionId: "t" },
    );
    const elapsed = Date.now() - started;

    assert.equal(result.ok, false);
    assert.match(result.content, /超时/);
    assert.ok(elapsed < 2_000, `fetch 必须在超时附近被中断：${elapsed}ms`);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("agent loop：工具超时后主循环继续下一轮，模型能看到失败原因并收尾", async () => {
  const dir = workspace();
  const session = newSession(dir);
  const registry = new ToolRegistry({ defaultTimeoutMs: 30 }).register(
    waitingTool({ name: "blackhole", timeoutMs: 30 }),
  );
  const provider = new ScriptedProvider([
    callTool("call_1", "blackhole", {}),
    say("工具超时了，我用已有信息给出结论。"),
  ]);
  const loop = new AgentLoop({ provider, registry, session, workspace: dir, maxTurns: 4 });

  const started = Date.now();
  const result = await loop.run("调用一个会卡住的工具");
  const elapsed = Date.now() - started;

  assert.equal(result.reason, "completed");
  assert.equal(result.turns, 2, "超时后应进入下一轮模型请求");
  assert.equal(result.toolCalls, 1);
  assert.ok(elapsed < 2_000, `主循环不应卡死：${elapsed}ms`);

  const toolResults = session.filter("tool.result");
  assert.equal(toolResults.length, 1);
  assert.equal(toolResults[0]!.ok, false);
  assert.match(toolResults[0]!.content, /超时/);
  assert.equal(provider.requests.length, 2);
  assert.ok(
    provider.requests[1]!.messages.some(
      (message) => message.role === "tool" && /超时/.test(message.content),
    ),
    "超时结果必须回灌给模型",
  );
});

test("agent loop：取消正在执行的工具，所有 tool_call 都有结果并 cancelled 退出", async () => {
  const dir = workspace();
  const session = newSession(dir);
  const registry = new ToolRegistry({ defaultTimeoutMs: 5_000 });
  const started = deferred();
  registry.register(waitingTool({ name: "slow", onStart: started.resolve }));

  const reply: LlmReply = {
    text: "",
    toolCalls: [
      { id: "call_1", name: "slow", arguments: "{}" },
      { id: "call_2", name: "slow", arguments: '{"second":true}' },
    ],
  };
  const provider = new ScriptedProvider([reply, say("这一轮不应到达")]);
  const loop = new AgentLoop({ provider, registry, session, workspace: dir, maxTurns: 4 });

  const controller = new AbortController();
  const running = loop.run("同时调用两个慢工具", controller.signal);
  await started.promise;
  controller.abort();
  const result = await running;

  assert.equal(result.reason, "cancelled");
  assert.equal(result.turns, 1);
  assert.equal(result.toolCalls, 1, "只统计真正执行过的工具");

  const toolResults = session.filter("tool.result");
  assert.equal(toolResults.length, 2, "两个 tool_call 都必须补结果");
  assert.deepEqual(toolResults.map((event) => event.callId), ["call_1", "call_2"]);
  assert.ok(toolResults.every((event) => !event.ok));
  assert.match(toolResults[0]!.content, /取消/);
  assert.match(toolResults[1]!.content, /取消/);

  assert.deepEqual(findDanglingToolCalls(session.all), [], "不能留下未闭合的工具调用");
  assert.equal(session.filter("turn.end").at(-1)?.reason, "cancelled");
  assert.equal(provider.requests.length, 1, "取消后不应再请求模型");
});

test("agent loop：maxTurns 收尾请求被取消时只落一条 cancelled，不误报 max-turns", async () => {
  const dir = workspace();
  const session = newSession(dir);
  const registry = new ToolRegistry({ defaultTimeoutMs: 1_000 }).register(echoTool);
  const summaryStarted = deferred();
  let calls = 0;

  const provider: LlmProvider = {
    name: "hanging-summary",
    async chat(_req, signal): Promise<LlmReply> {
      calls += 1;
      if (calls === 1) return callTool("call_1", "echo", { value: "done" });
      summaryStarted.resolve();
      return new Promise<LlmReply>((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    },
  };

  const loop = new AgentLoop({ provider, registry, session, workspace: dir, maxTurns: 1 });
  const controller = new AbortController();
  const running = loop.run("调用工具后强制收尾", controller.signal);

  await summaryStarted.promise;
  controller.abort();
  const result = await running;

  assert.equal(result.reason, "cancelled");
  const ends = session.filter("turn.end");
  assert.equal(ends.length, 1, "一个回合只能有一条 turn.end");
  assert.equal(ends[0]!.reason, "cancelled");
  assert.deepEqual(findDanglingToolCalls(session.all), []);
});

test("agent loop：正常工具调用行为保持不变", async () => {
  const dir = workspace();
  const session = newSession(dir);
  const registry = new ToolRegistry({ defaultTimeoutMs: 1_000 }).register(echoTool);
  const provider = new ScriptedProvider([
    callTool("call_1", "echo", { value: "unchanged" }),
    say("正常结束。"),
  ]);
  const loop = new AgentLoop({ provider, registry, session, workspace: dir, maxTurns: 4 });

  const result = await loop.run("调用正常工具");

  assert.equal(result.reason, "completed");
  assert.equal(result.turns, 2);
  assert.equal(result.toolCalls, 1);
  const toolResults = session.filter("tool.result");
  assert.equal(toolResults.length, 1);
  assert.equal(toolResults[0]!.ok, true);
  assert.equal(toolResults[0]!.content, "unchanged");
  assert.deepEqual(findDanglingToolCalls(session.all), []);
});
