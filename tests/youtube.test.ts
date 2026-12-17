/**
 * youtube：按频道取播放量最高的视频。
 */
import assert from "node:assert/strict";
import test from "node:test";

import { resolveChannelId, youtubeTool } from "../src/core/tools/youtube";

const ctx = { workspace: ".", sessionId: "s" };

/** route: `${pathname}${search 含 order=viewCount ? "?order" : ""}` */
function mockApi(routes: Record<string, unknown>) {
  const original = globalThis.fetch;
  const calls: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    calls.push(url);
    const parsed = new URL(url);
    const path = parsed.pathname.replace("/youtube/v3", "");
    const key = parsed.searchParams.get("order") === "viewCount" ? `${path}?order` : path;
    const body = routes[key] ?? routes[path];
    if (body === undefined) {
      return new Response(JSON.stringify({ error: { message: "not mocked" } }), { status: 400 });
    }
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { calls, restore: () => { globalThis.fetch = original; } };
}

const CHANNEL = { items: [{ id: "UC1", snippet: { title: "国家地理" }, contentDetails: { relatedPlaylists: { uploads: "UU1" } } }] };

test("handle 解析成频道 ID", async () => {
  const { restore } = mockApi({ "/channels": CHANNEL });
  try {
    const result = await resolveChannelId("@testchannel", "k");
    assert.equal(result.id, "UC1");
    assert.equal(result.title, "国家地理");
  } finally { restore(); }
});

test("UC 开头的 ID 直接使用，不发请求", async () => {
  const { calls, restore } = mockApi({});
  try {
    const result = await resolveChannelId("UCabcdefghijklmnopqrstuv", "k");
    assert.equal(result.id, "UCabcdefghijklmnopqrstuv");
    assert.equal(calls.length, 0);
  } finally { restore(); }
});

test("频道 URL 也能解析", async () => {
  const { restore } = mockApi({});
  try {
    const result = await resolveChannelId("https://www.youtube.com/channel/UCxyz123", "k");
    assert.equal(result.id, "UCxyz123");
  } finally { restore(); }
});

test("全量模式：翻上传列表并统计，按播放量降序", async () => {
  process.env.YOUTUBE_API_KEY = "k";
  const { restore } = mockApi({
    "/channels": CHANNEL,
    "/playlistItems": { items: [{ contentDetails: { videoId: "v1" } }, { contentDetails: { videoId: "v2" } }] },
    "/videos": {
      items: [
        { id: "v1", snippet: { title: "低播放", description: "甲", publishedAt: "2024-01-01T00:00:00Z" }, statistics: { viewCount: "100" } },
        { id: "v2", snippet: { title: "高播放", description: "乙", publishedAt: "2016-05-22T00:00:00Z" }, statistics: { viewCount: "2983886" } },
      ],
    },
  });
  try {
    const result = await youtubeTool.run({ channel: "@NGCTaiwan", max: 2 }, ctx);
    assert.equal(result.ok, true);
    assert.match(result.content, /全量扫描/);
    assert.match(result.content, /2,983,886/);
    assert.match(result.content, /youtube\.com\/watch\?v=v2/);
    const first = result.content.indexOf("高播放");
    const second = result.content.indexOf("低播放");
    assert.ok(first >= 0 && first < second, "播放量高的排前面");
  } finally {
    restore();
    delete process.env.YOUTUBE_API_KEY;
  }
});

test("快速模式：只调搜索接口，返回候选", async () => {
  process.env.YOUTUBE_API_KEY = "k";
  const { calls, restore } = mockApi({
    "/channels": CHANNEL,
    "/search?order": { items: [{ id: { videoId: "v9" } }] },
    "/videos": { items: [{ id: "v9", snippet: { title: "候选视频" }, statistics: { viewCount: "5000" } }] },
  });
  try {
    const result = await youtubeTool.run({ channel: "@x", fast: true }, ctx);
    assert.equal(result.ok, true);
    assert.match(result.content, /快速模式/);
    assert.match(result.content, /候选视频/);
    assert.ok(calls.some((url) => url.includes("order=viewCount")));
  } finally {
    restore();
    delete process.env.YOUTUBE_API_KEY;
  }
});

test("单批统计失败不影响整体（仍返回其余结果）", async () => {
  process.env.YOUTUBE_API_KEY = "k";
  const original = globalThis.fetch;
  let statCalls = 0;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes("/channels")) return new Response(JSON.stringify(CHANNEL), { status: 200 });
    if (url.includes("/playlistItems")) {
      return new Response(JSON.stringify({ items: [{ contentDetails: { videoId: "v1" } }] }), { status: 200 });
    }
    statCalls += 1;
    // 第一批失败，后续成功
    if (statCalls === 1) return new Response("boom", { status: 500 });
    return new Response(JSON.stringify({ items: [{ id: "v1", snippet: { title: "幸存视频" }, statistics: { viewCount: "42" } }] }), { status: 200 });
  }) as typeof fetch;
  try {
    const result = await youtubeTool.run({ channel: "@x" }, ctx);
    assert.equal(result.ok, true, "不能因为一批失败就整次失败");
    assert.match(result.content, /幸存视频|没有可查询/);
  } finally {
    globalThis.fetch = original;
    delete process.env.YOUTUBE_API_KEY;
  }
});

test("没有 key 时明确报错", async () => {
  delete process.env.YOUTUBE_API_KEY;
  const result = await youtubeTool.run({ channel: "@x" }, ctx);
  assert.equal(result.ok, false);
  assert.match(result.content, /YOUTUBE_API_KEY/);
});