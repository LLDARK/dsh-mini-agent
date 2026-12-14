/**
 * 同站连续失败提示（Q3）回归测试。
 *
 * 现场：Q3 知乎题 88 秒、17 次工具调用，反复换路径试 zhihu.com 与 archive.org。
 * 修复：同一 host 连续失败 2 次，就在失败结果里追加 [hint] 让模型换源或收尾。
 */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { AgentLoop } from "../src/core/agent-loop";
import { ScriptedProvider, callTool, say } from "../src/core/llm/scripted";
import { Session } from "../src/core/session";
import { ToolRegistry } from "../src/core/tools/registry";
import type { Tool, ToolResult } from "../src/core/types";

function makeWorkspace(): string {
  return mkdtempSync(join(tmpdir(), "host-hint-"));
}

/** 按 URL 决定成败的取页工具。 */
function flakyTool(failing: Set<string>): Tool {
  return {
    schema: {
      name: "fetch_page",
      description: "测试用",
      parameters: {
        type: "object",
        properties: { url: { type: "string" } },
        required: ["url"],
        additionalProperties: false,
      },
    },
    run: async (args): Promise<ToolResult> => {
      const url = String(args.url ?? "");
      const host = new URL(url).hostname;
      if (failing.has(host)) return { ok: false, content: `STATUS: 403\nURL: ${url}` };
      return { ok: true, content: `STATUS: 200\nURL: ${url}` };
    },
  };
}

async function runWith(urls: string[], failing: string[]): Promise<Session> {
  const workspace = makeWorkspace();
  const session = Session.open({ dir: join(workspace, ".harness", "sessions"), workspace });
  const steps = urls.map((url, i) => callTool(`c${i}`, "fetch_page", { url }));
  steps.push(say("收尾。"));
  const loop = new AgentLoop({
    provider: new ScriptedProvider(steps),
    registry: new ToolRegistry({ defaultTimeoutMs: 2_000 }).register(flakyTool(new Set(failing))),
    session,
    workspace,
    maxTurns: 10,
  });
  await loop.run("抓页面");
  return session;
}

function contents(session: Session): string[] {
  return session.filter("tool.result").map((event) => event.content);
}

test("同一站点连续失败 2 次：第二次的结果里出现 [hint]", async () => {
  const session = await runWith(
    ["https://www.zhihu.com/a", "https://www.zhihu.com/b"],
    ["www.zhihu.com"],
  );
  const contents_ = contents(session);
  assert.equal(contents_.length, 2);
  assert.doesNotMatch(contents_[0]!, /\[hint\]/, "第一次失败不该提示");
  assert.match(contents_[1]!, /\[hint\]/, "第二次失败要提示");
  assert.match(contents_[1]!, /www\.zhihu\.com/, "提示里要带域名");
  assert.match(contents_[1]!, /停止在该站点换路径/, "提示要明确要求停手");
});

test("不同站点各失败一次：不触发提示", async () => {
  const session = await runWith(
    ["https://a.example.com/x", "https://b.example.com/y"],
    ["a.example.com", "b.example.com"],
  );
  const contents_ = contents(session);
  assert.ok(contents_.every((text) => !text.includes("[hint]")), "跨站点不累计");
});

test("失败—成功—失败：计数清零，不触发提示", async () => {
  const workspace = makeWorkspace();
  const session = Session.open({ dir: join(workspace, ".harness", "sessions"), workspace });
  let call = 0;
  const tool: Tool = {
    schema: {
      name: "fetch_page",
      description: "测试用",
      parameters: { type: "object", properties: { url: { type: "string" } }, required: ["url"], additionalProperties: false },
    },
    run: async (): Promise<ToolResult> => {
      call += 1;
      // 第 1 次失败、第 2 次成功、第 3 次失败
      return call === 2 ? { ok: true, content: "STATUS: 200" } : { ok: false, content: "STATUS: 403" };
    },
  };
  const steps = [
    callTool("c1", "fetch_page", { url: "https://x.example.com/1" }),
    callTool("c2", "fetch_page", { url: "https://x.example.com/2" }),
    callTool("c3", "fetch_page", { url: "https://x.example.com/3" }),
    say("收尾。"),
  ];
  const loop = new AgentLoop({
    provider: new ScriptedProvider(steps),
    registry: new ToolRegistry({ defaultTimeoutMs: 2_000 }).register(tool),
    session,
    workspace,
    maxTurns: 10,
  });
  await loop.run("抓页面");

  const contents_ = contents(session);
  assert.doesNotMatch(contents_[0]!, /\[hint\]/);
  assert.doesNotMatch(contents_[2]!, /\[hint\]/, "成功一次后计数清零，第三次失败不该提示");
});

test("成功结果里不会出现 [hint]", async () => {
  const session = await runWith(
    ["https://ok.example.com/a", "https://ok.example.com/b", "https://ok.example.com/c"],
    [],
  );
  assert.ok(contents(session).every((text) => !text.includes("[hint]")));
});