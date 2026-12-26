/**
 * Serper 后端（Google 结果，替 Tavily 的免费额度）。
 */
import assert from "node:assert/strict";
import test from "node:test";

import { webSearchTool } from "../src/core/tools/web-search";

function mockFetch(payload: unknown, status = 200) {
  const calls: Array<{ url: string; body: unknown; headers: Record<string, string> }> = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    calls.push({
      url: String(url),
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
      headers: (init?.headers ?? {}) as Record<string, string>,
    });
    return new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { calls, restore: () => { globalThis.fetch = original; } };
}

const CTX = { workspace: ".", sessionId: "s" };

test("serper 后端：正确拼请求并解析结果", async () => {
  process.env.SERPER_API_KEY = "test-serper-key";
  const { calls, restore } = mockFetch({
    organic: [
      { title: "结果一", link: "https://a.example/1", snippet: "摘要一", date: "2026-12-01" },
      { title: "结果二", link: "https://b.example/2", snippet: "摘要二" },
    ],
  });
  try {
    const result = await webSearchTool.run({ query: "测试查询", count: 5, backend: "serper" }, CTX);
    assert.equal(result.ok, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.url, "https://google.serper.dev/search");
    assert.equal((calls[0]!.headers as Record<string, string>)["X-API-KEY"], "test-serper-key");
    assert.equal((calls[0]!.body as { q: string }).q, "测试查询");
    assert.equal((calls[0]!.body as { num: number }).num, 5);
    assert.match(result.content, /结果一/);
    assert.match(result.content, /https:\/\/a\.example\/1/);
    assert.match(result.content, /2026-12-01/);
  } finally {
    restore();
    delete process.env.SERPER_API_KEY;
  }
});

test("serper 后端：没有 key 时自动兜底，全失败才报错", async () => {
  delete process.env.SERPER_API_KEY;
  const original = globalThis.fetch;
  // 其它后端也全部失败，避免测试触网
  globalThis.fetch = (async () => new Response("down", { status: 500 })) as typeof fetch;
  try {
    const result = await webSearchTool.run({ query: "x", backend: "serper" }, CTX);
    assert.equal(result.ok, false);
    assert.match(result.content, /缺少对应的 API Key/);
  } finally {
    globalThis.fetch = original;
  }
});

test("serper 返回非 200 时把状态带出来", async () => {
  process.env.SERPER_API_KEY = "k";
  const { restore } = mockFetch({ message: "unauthorized" }, 401);
  try {
    const result = await webSearchTool.run({ query: "x", backend: "serper" }, CTX);
    assert.equal(result.ok, false);
    assert.match(result.content, /401/);
  } finally {
    restore();
    delete process.env.SERPER_API_KEY;
  }
});