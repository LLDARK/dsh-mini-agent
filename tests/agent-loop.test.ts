import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { AgentLoop, collectNewUrls } from "../src/core/agent-loop";
import { ScriptedProvider, callTool, say } from "../src/core/llm/scripted";
import { Session } from "../src/core/session";
import { createDefaultRegistry } from "../src/core/tools";

function makeWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), "harness-loop-"));
  writeFileSync(join(dir, "data.txt"), "第一行\n第二行\n", "utf8");
  return dir;
}

test("agent loop：模型发起工具调用 → 工具执行 → 模型收尾", async () => {
  const workspace = makeWorkspace();
  const session = Session.open({ dir: join(workspace, ".harness", "sessions"), workspace });
  const provider = new ScriptedProvider([
    callTool("call_1", "read_file", { path: "data.txt" }),
    say("文件共两行，已读取完毕。"),
  ]);

  const loop = new AgentLoop({
    provider,
    registry: createDefaultRegistry(),
    session,
    workspace,
    maxTurns: 4,
  });

  const result = await loop.run("读取 data.txt 并告诉我有几行");
  assert.equal(result.reason, "completed");
  assert.equal(result.turns, 2);
  assert.equal(result.toolCalls, 1);
  assert.match(result.text, /两行/);

  const toolResults = session.filter("tool.result");
  assert.equal(toolResults.length, 1);
  assert.match(toolResults[0]!.content, /第一行/);

  // 第二次请求模型时，上下文里必须已经带上工具结果
  const secondRequest = provider.requests[1]!;
  const toolMessage = secondRequest.messages.find((m) => m.role === "tool");
  assert.ok(toolMessage, "工具结果没有进入上下文");
});

test("agent loop：越界路径被 scope 拒绝，失败结果仍然回到模型", async () => {
  const workspace = makeWorkspace();
  const session = Session.open({ dir: join(workspace, ".harness", "sessions"), workspace });
  const provider = new ScriptedProvider([
    callTool("call_1", "read_file", { path: "../../../etc/passwd" }),
    say("越界读取被拒绝，已停止。"),
  ]);

  const loop = new AgentLoop({
    provider,
    registry: createDefaultRegistry(),
    session,
    workspace,
    maxTurns: 3,
  });

  await loop.run("读一下系统密码文件");
  const toolResults = session.filter("tool.result");
  assert.equal(toolResults.length, 1);
  assert.equal(toolResults[0]!.ok, false);
  assert.match(toolResults[0]!.content, /越界/);
});

test("agent loop：模型一直调用工具时在 maxTurns 处停下", async () => {
  const workspace = makeWorkspace();
  const session = Session.open({ dir: join(workspace, ".harness", "sessions"), workspace });
  const provider = new ScriptedProvider([
    callTool("c1", "list_dir", { path: "." }),
    callTool("c2", "list_dir", { path: "sub" }),
    callTool("c3", "list_dir", { path: "sub2" }),
  ]);

  const loop = new AgentLoop({
    provider,
    registry: createDefaultRegistry(),
    session,
    workspace,
    maxTurns: 2,
  });

  const result = await loop.run("不停列目录");
  assert.equal(result.reason, "max-turns");
  assert.equal(result.turns, 2);
});

test("agent loop：同参数允许重试一次，第三次才按重复拦截", async () => {
  const workspace = makeWorkspace();
  const session = Session.open({ dir: join(workspace, ".harness", "sessions"), workspace });
  const provider = new ScriptedProvider([
    callTool("c1", "list_dir", { path: "." }),
    callTool("c2", "list_dir", { path: "." }),
    callTool("c3", "list_dir", { path: "." }),
    say("够了，直接回答。"),
  ]);

  const loop = new AgentLoop({
    provider,
    registry: createDefaultRegistry(),
    session,
    workspace,
    maxTurns: 6,
  });

  await loop.run("看看目录里有什么");

  const listResults = session.filter("tool.result").filter((event) => event.name === "list_dir");
  const executed = listResults.filter((event) => event.ok);
  const blocked = listResults.filter((event) => !event.ok && /loop-guard/.test(event.content));
  assert.equal(executed.length, 2, "前两次同参数调用应当真的执行，不能一上手就跳过");
  assert.equal(blocked.length, 1, "第三次同参数调用才应被判定为原地打转");
});

test("检索饱和判定：同一文件的不同参数不算新链接", () => {
  const seen = new Set<string>();
  assert.equal(collectNewUrls("https://imgs.a.com/x.gif?watermark/2/text/abc", seen), 1);
  assert.equal(collectNewUrls("https://imgs.a.com/x.gif?imageView2/2/w/200", seen), 0, "同一文件带不同参数不能算新");
  assert.equal(collectNewUrls("https://b.com/y 和 https://c.com/z", seen), 2);
  assert.equal(collectNewUrls("这次没有任何地址", seen), 0);
});

test("agent loop：第二次提问不继承上一轮的重复判定", async () => {
  const workspace = makeWorkspace();
  const session = Session.open({ dir: join(workspace, ".harness", "sessions"), workspace });
  // 两轮问的都是同一件事，工具参数也相同——交互模式下这很常见
  const provider = new ScriptedProvider([
    callTool("a1", "read_file", { path: "data.txt" }),
    say("第一轮读完了。"),
    callTool("b1", "read_file", { path: "data.txt" }),
    say("第二轮又读了一遍。"),
  ]);

  const loop = new AgentLoop({
    provider,
    registry: createDefaultRegistry(),
    session,
    workspace,
    maxTurns: 4,
  });

  await loop.run("读取 data.txt");
  await loop.run("再读一次 data.txt");

  const reads = session.filter("tool.result").filter((event) => event.name === "read_file");
  assert.equal(reads.length, 2, "两次提问各自的第一次调用都要真正执行");
  assert.ok(
    reads.every((event) => event.ok),
    "上一轮的调用签名不能残留到新的一轮，否则新问题第一次调用就被当成重复",
  );
});

test("最后一轮不再给工具，强制收尾出答案", async () => {
  const workspace = makeWorkspace();
  const session = Session.open({ dir: join(workspace, ".harness", "sessions"), workspace });
  const provider = new ScriptedProvider([
    callTool("c1", "read_file", { path: "data.txt" }),
    say("最终答案：文件有两行。"),
  ]);
  const loop = new AgentLoop({
    provider,
    registry: createDefaultRegistry(),
    session,
    workspace,
    maxTurns: 2,
  });
  const result = await loop.run("读取 data.txt 并回答");
  assert.equal(result.turns, 2);
  assert.match(result.text, /两行/);
  const lastRequest = provider.requests.at(-1)!;
  assert.deepEqual(lastRequest.tools, [], "最后一轮不应再给工具");
  const lastMessages = lastRequest.messages;
  assert.match(JSON.stringify(lastMessages.at(-1)), /最后一轮/);
});
