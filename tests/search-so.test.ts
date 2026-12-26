/**
 * 多引擎搜索：360 后端 + 指定后端失败时自动兜底。
 */
import assert from "node:assert/strict";
import test from "node:test";

import { __testing, webSearchTool } from "../src/core/tools/web-search";

const ctx = { workspace: ".", sessionId: "s" };

const SO_HTML = `<html><body>
<ul>
<li class="res-list" data-result-type="normal">
  <h3 class="res-title"><a href="https://www.so.com/link?m=abc" data-mdurl="https://news.example.com/a.html"><em>DeepSeek</em> 发布</a></h3>
  <p class="res-desc"><span>2026年7月19日</span><span data-result-summary>这是摘要内容</span></p>
</li>
</ul></body></html>`;

test("360 后端：从结果页取标题、真实地址、摘要", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(SO_HTML, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } })) as typeof fetch;
  try {
    const hits = await __testing.searchSo360("DeepSeek 发布", 5, AbortSignal.timeout(5000));
    assert.equal(hits.length, 1);
    assert.equal(hits[0]!.url, "https://news.example.com/a.html", "用 data-mdurl 而不是跳转链接");
    assert.match(hits[0]!.title, /DeepSeek/);
    assert.match(hits[0]!.snippet, /摘要内容/);
  } finally {
    globalThis.fetch = original;
  }
});

test("指定后端失败时自动用其它后端兜底", async () => {
  const original = globalThis.fetch;
  process.env.SERPER_API_KEY = "k";
  const rss = `<rss><channel><item>
    <title>Bing 兜底结果</title>
    <link>https://fallback.example.com/x</link>
    <description>来自 Bing 的摘要</description>
  </item></channel></rss>`;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes("serper.dev")) return new Response("boom", { status: 500 });
    if (url.includes("bing.com") && url.includes("format=rss")) {
      return new Response(rss, { status: 200, headers: { "content-type": "application/xml" } });
    }
    if (url.includes("so.com")) return new Response(SO_HTML, { status: 200, headers: { "content-type": "text/html" } });
    return new Response("no", { status: 500 });
  }) as typeof fetch;
  try {
    const result = await webSearchTool.run({ query: "DeepSeek 发布", backend: "serper", count: 5 }, ctx);
    assert.equal(result.ok, true);
    assert.match(result.content, /Bing 兜底结果/);
    assert.match(result.content, /失败.*serper/);
  } finally {
    globalThis.fetch = original;
    delete process.env.SERPER_API_KEY;
  }
});
test("fusion 可用 SEARCH_FUSION_EXCLUDE 排除后端（如 tavily 额度紧张）", async () => {
  const original = globalThis.fetch;
  process.env.SERPER_API_KEY = "k";
  process.env.TAVILY_API_KEY = "k2";
  process.env.SEARCH_FUSION_EXCLUDE = "tavily";
  let tavilyCalled = false;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes("tavily")) tavilyCalled = true;
    return new Response("down", { status: 500 });
  }) as typeof fetch;
  try {
    await __testing.searchFusion("测试查询", 5, AbortSignal.timeout(5000));
    assert.equal(tavilyCalled, false, "被排除的后端不应被调用");
  } finally {
    globalThis.fetch = original;
    delete process.env.SERPER_API_KEY;
    delete process.env.TAVILY_API_KEY;
    delete process.env.SEARCH_FUSION_EXCLUDE;
  }
});
