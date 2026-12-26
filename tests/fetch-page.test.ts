/**
 * fetch_page：拒绝明文 HTTP、长文用 offset 续读。
 */
import assert from "node:assert/strict";
import test from "node:test";

import { fetchPageTool } from "../src/core/tools/fetch-page";

const ctx = { workspace: ".", sessionId: "s" };
const LONG_TEXT = Array.from({ length: 400 }, (_, i) => String.fromCharCode(65 + (i % 26))).join("");

function mockHtml(html: string) {
  const original = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(html, {
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8" },
    })) as typeof fetch;
  return () => { globalThis.fetch = original; };
}

test("明文 HTTP 页面直接拒绝（平台代理会拦 HTTP 并中止整题）", async () => {
  const result = await fetchPageTool.run({ url: "http://www.ctha.com.cn/list-23-94.html" }, ctx);
  assert.equal(result.ok, false);
  assert.match(result.content, /明文 HTTP/);
  assert.match(result.content, /https:\/\//);
});

test("offset 续读：从指定位置开始并给出下一次 offset", async () => {
  const restore = mockHtml(`<html><head><title>t</title></head><body><p>${LONG_TEXT}</p></body></html>`);
  try {
    const first = await fetchPageTool.run({ url: "https://example.com/long", max_chars: 100 }, ctx);
    assert.equal(first.ok, true);
    assert.ok(first.content.includes(LONG_TEXT.slice(0, 50)), "第一段应是开头的内容");

    const second = await fetchPageTool.run(
      { url: "https://example.com/long", max_chars: 100, offset: 100 },
      ctx,
    );
    assert.equal(second.ok, true);
    assert.match(second.content, /\[续读\] 从第 100 字符开始/);
    assert.match(second.content, /offset=200/);
    // 第二段带续读标记，并告诉模型下一段的 offset
    assert.match(second.content, /\[续读\] 从第 100 字符开始/);
    assert.match(second.content, /offset=200/);
  } finally {
    restore();
  }
});

test("offset 读到末尾时说明已到末尾", async () => {
  const restore = mockHtml(`<html><body><p>${LONG_TEXT}</p></body></html>`);
  try {
    const result = await fetchPageTool.run(
      { url: "https://example.com/long", max_chars: 100, offset: 350 },
      ctx,
    );
    assert.equal(result.ok, true);
    assert.match(result.content, /已到末尾/);
  } finally {
    restore();
  }
});