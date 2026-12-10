import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { BenchArgError, parseBenchArgs, redact } from "../src/core/bench/args";
import { cleanAnswer, ensureAnswer, extractResultBlock, formatResultBlock } from "../src/core/bench/results";
import { buildTrace, serializeTrace, validateTrace } from "../src/core/bench/trace";
import { collectOutputs } from "../src/core/bench/outputs";
import type { AgentEvent } from "../src/core/session/types";

test("parseBenchArgs 解析 Runner 的固定三组参数", () => {
  const args = parseBenchArgs([
    "--baseurl",
    "https://bench.example/model/v1",
    "--key",
    "temp-key",
    "prompt",
    "求 19 与 23 的和。",
  ]);
  assert.equal(args.baseUrl, "https://bench.example/model/v1");
  assert.equal(args.key, "temp-key");
  assert.equal(args.prompt, "求 19 与 23 的和。");
});

test("parseBenchArgs 保留提示词里的换行与引号", () => {
  const prompt = '第一行\n"引号" 与 空格\n![附件 1](https://example.org/a.png)';
  const args = parseBenchArgs(["--baseurl", "http://x/v1", "--key", "k", "prompt", prompt]);
  assert.equal(args.prompt, prompt);
});

test("parseBenchArgs 去掉 baseurl 末尾斜杠", () => {
  const args = parseBenchArgs(["--baseurl", "http://x/v1///", "--key", "k", "prompt", "p"]);
  assert.equal(args.baseUrl, "http://x/v1");
});

test("parseBenchArgs 缺参数时报错", () => {
  assert.throws(() => parseBenchArgs(["--key", "k", "prompt", "p"]), BenchArgError);
  assert.throws(() => parseBenchArgs(["--baseurl", "http://x", "prompt", "p"]), BenchArgError);
  assert.throws(() => parseBenchArgs(["--baseurl", "http://x", "--key", "k"]), BenchArgError);
});

test("parseBenchArgs 拒绝来路不明的位置参数", () => {
  assert.throws(
    () => parseBenchArgs(["--baseurl", "http://x", "--key", "k", "prompt", "p", "多余"]),
    BenchArgError,
  );
});

test("redact 抹掉临时凭据", () => {
  const scrub = redact("sk-secret");
  assert.equal(scrub("Bearer sk-secret / sk-secret"), "Bearer [REDACTED] / [REDACTED]");
});

test("cleanAnswer 剥掉思考、协议块、代码围栏与前缀", () => {
  assert.equal(cleanAnswer("答案：42"), "42");
  assert.equal(cleanAnswer("<hb_result>{}</hb_result>42"), "42");
  assert.equal(cleanAnswer("```text\n答案：42\n```"), "42");
  assert.equal(cleanAnswer("推理中…" + "</think>" + "42"), "42");
});

test("cleanAnswer 去掉多余空白但保留段落", () => {
  assert.equal(cleanAnswer("  42  \n\n\n\n  依据：19+23  "), "42\n\n依据：19+23");
});

test("ensureAnswer 空答案有兜底", () => {
  assert.equal(ensureAnswer("   "), "未能得到确定结论");
  assert.equal(ensureAnswer("", "42"), "42");
});

test("结果块可往返，且拒绝多余字段", () => {
  const result = {
    answer: "42",
    outputs: [{ path: "answer.txt", content: "答案文件" }],
    trace: "C:\\tmp\\bench_trace.jsonl",
  };
  const block = formatResultBlock(result);
  assert.match(block, /^<hb_result>\n[\s\S]+\n<\/hb_result>$/);
  assert.deepEqual(extractResultBlock(block), result);

  const extra = '<hb_result>{"answer":"42","outputs":[],"trace":"C:\\\\t.jsonl","x":1}</hb_result>';
  assert.throws(() => extractResultBlock(extra));
  const badOutput = '<hb_result>{"answer":"42","outputs":[{"path":"a.txt"}],"trace":"C:\\\\t.jsonl"}</hb_result>';
  assert.throws(() => extractResultBlock(badOutput));
});

test("buildTrace 投影出 system / user / assistant / tool，seq 连续", () => {
  const events: AgentEvent[] = [
    { seq: 1, ts: "2026-01-01T00:00:00.000Z", type: "session.start", goal: "g", model: "m", workspace: "/w" },
    { seq: 2, ts: "2026-01-01T00:00:01.000Z", type: "user.message", text: "求 19 与 23 的和" },
    {
      seq: 3,
      ts: "2026-01-01T00:00:02.000Z",
      type: "assistant.message",
      text: "",
      toolCalls: [{ id: "call_1", name: "write_file", arguments: '{"path":"a.txt","content":"42"}' }],
    },
    {
      seq: 4,
      ts: "2026-01-01T00:00:03.000Z",
      type: "tool.result",
      callId: "call_1",
      name: "write_file",
      ok: true,
      content: "已写入 a.txt",
    },
    { seq: 5, ts: "2026-01-01T00:00:04.000Z", type: "assistant.message", text: "42", toolCalls: [] },
    { seq: 6, ts: "2026-01-01T00:00:05.000Z", type: "turn.end", reason: "completed", turns: 1 },
  ];

  const trace = buildTrace(events, {
    systemPrompt: "系统提示",
    startedAt: Date.parse("2026-01-01T00:00:00.000Z"),
  });

  assert.deepEqual(validateTrace(trace), []);
  assert.equal(trace.length, 5);
  assert.equal(trace[0]!.role, "system");
  assert.equal(trace[0]!.turn, 0);

  const tool = trace.find((record) => record.role === "tool");
  assert.ok(tool);
  assert.equal(tool.name, "write_file");
  assert.deepEqual(tool.arguments, { path: "a.txt", content: "42" });
  assert.equal(typeof tool.result, "string");
  // 工具结果属于发起它的那一轮
  assert.equal(tool.turn, 1);
  // 同一轮里的多轮工具往返都是 turn=1（与平台示例一致）
  assert.equal(trace.at(-1)!.turn, 1);
});

test("同一轮内的工具往返不改变 turn，只按用户消息递增", () => {
  const events: AgentEvent[] = [
    { seq: 1, ts: "2026-01-01T00:00:00.000Z", type: "user.message", text: "q1" },
    { seq: 2, ts: "2026-01-01T00:00:01.000Z", type: "assistant.message", text: "", toolCalls: [{ id: "c1", name: "web_search", arguments: "{}" }] },
    { seq: 3, ts: "2026-01-01T00:00:02.000Z", type: "tool.result", callId: "c1", name: "web_search", ok: true, content: "ok" },
    { seq: 4, ts: "2026-01-01T00:00:03.000Z", type: "assistant.message", text: "a1", toolCalls: [] },
  ];
  const trace = buildTrace(events, { systemPrompt: "s", startedAt: 1 });
  const turns = trace.filter((record) => record.role !== "system").map((record) => record.turn);
  assert.deepEqual(turns, [1, 1, 1, 1]);
});

test("serializeTrace 一行一条、末尾换行、无空行", () => {
  const trace = buildTrace([], { systemPrompt: "s", startedAt: 1_700_000_000_000 });
  const text = serializeTrace(trace);
  assert.equal(text.endsWith("\n"), true);
  assert.equal(text.split("\n").filter((line) => line === "").length, 1);
  assert.equal(JSON.parse(text.trim()).role, "system");
});

test("collectOutputs 只收本次新增的文件，并跳过轨迹", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-outputs-"));
  try {
    const oldFile = join(dir, "old.txt");
    await writeFile(oldFile, "old", "utf8");
    const past = new Date(Date.now() - 3600_000);
    await utimes(oldFile, past, past);

    const fresh = join(dir, "answer.txt");
    await writeFile(fresh, "42", "utf8");
    const trace = join(dir, "bench_trace.jsonl");
    await writeFile(trace, '{"seq":0}\n', "utf8");
    const nested = join(dir, "reports");
    await rm(nested, { recursive: true, force: true });

    const outputs = await collectOutputs({
      root: dir,
      sinceMs: Date.now() - 60_000,
      exclude: [trace],
    });
    const names = outputs.map((item) => item.path);
    assert.ok(names.includes("answer.txt"));
    assert.ok(!names.includes("old.txt"));
    assert.ok(!names.includes("bench_trace.jsonl"));
    const answer = outputs.find((item) => item.path === "answer.txt");
    assert.ok(answer && answer.content.length > 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});