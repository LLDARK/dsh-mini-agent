/**
 * 渐进式披露：初始只暴露核心工具，其余由 load_tools 按需启用。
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
import type { Tool } from "../src/core/types";

function dummy(name: string): Tool {
  return {
    schema: {
      name,
      description: `${name} 的描述`,
      parameters: { type: "object", properties: {} },
    },
    async run() {
      return { ok: true, content: `${name} ok` };
    },
  };
}

function makeLoop(provider: ScriptedProvider) {
  const workspace = mkdtempSync(join(tmpdir(), "progressive-"));
  const session = Session.open({ dir: join(workspace, ".harness", "sessions"), workspace });
  const registry = new ToolRegistry()
    .register(dummy("web_search"))
    .register(dummy("fetch_page"))
    .register(dummy("youtube"));
  const loop = new AgentLoop({
    provider,
    registry,
    session,
    workspace,
    maxTurns: 6,
    progressiveTools: true,
    coreTools: ["web_search", "fetch_page"],
  });
  return { loop, session };
}

test("渐进式披露：初始只给核心工具 + load_tools，启用后下一轮可见", async () => {
  const provider = new ScriptedProvider([
    callTool("c1", "load_tools", { names: ["youtube"] }),
    say("最终答案：已启用。"),
  ]);
  const { loop } = makeLoop(provider);
  await loop.run("测试渐进式披露");

  const firstTools = (provider.requests[0]!.tools ?? []).map((tool) => tool.name);
  assert.deepEqual(firstTools.sort(), ["fetch_page", "load_tools", "web_search"].sort());

  const secondTools = (provider.requests.at(-1)!.tools ?? []).map((tool) => tool.name);
  assert.ok(secondTools.includes("youtube"), "启用后下一轮应该能看到 youtube");
});

test("load_tools 不传参数时列出所有可启用工具", async () => {
  const provider = new ScriptedProvider([
    callTool("c1", "load_tools", {}),
    say("列出来了。"),
  ]);
  const { loop, session } = makeLoop(provider);
  await loop.run("列工具");

  const result = session.filter("tool.result").find((event) => event.name === "load_tools");
  assert.ok(result);
  const text = String(result!.content);
  assert.match(text, /可启用的工具/);
  assert.match(text, /youtube/);
  assert.match(text, /youtube 的描述/);
});

test("非渐进模式仍然一次性暴露全部工具", async () => {
  const provider = new ScriptedProvider([say("ok")]);
  const workspace = mkdtempSync(join(tmpdir(), "progressive-off-"));
  const session = Session.open({ dir: join(workspace, ".harness", "sessions"), workspace });
  const registry = new ToolRegistry().register(dummy("web_search")).register(dummy("youtube"));
  const loop = new AgentLoop({ provider, registry, session, workspace, maxTurns: 2 });
  await loop.run("普通模式");
  const names = (provider.requests[0]!.tools ?? []).map((tool) => tool.name).sort();
  assert.deepEqual(names, ["web_search", "youtube"]);
});