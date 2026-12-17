/**
 * enumerate_list：列表页抽条目、跟翻页、按关键词与日期过滤。
 */
import assert from "node:assert/strict";
import test from "node:test";

import { enumerateListTool, findNextPage, parseListPage } from "../src/core/tools/enumerate-list";

const PAGE1 = `
<html><body>
<ul>
  <li><a href="/info/1001.htm">关于2024年秋季学期本科生选课的通知</a><span>2024-08-28</span></li>
  <li><a href="/info/1002.htm">2024年本科生奖学金评定通知</a><span>2024-09-02</span></li>
  <li><a href="/info/1003.htm">研究生开题通知</a><span>2024-09-10</span></li>
  <li><a href="/info/1004.htm">2024年10月本科生补考通知</a><span>2024-10-09</span></li>
</ul>
<a href="/list/2.htm">下一页</a>
</body></html>`;

const PAGE2 = `
<html><body>
<ul>
  <li><a href="/info/1005.htm">本科生转专业通知</a><span>2024-08-05</span></li>
  <li><a href="/info/1006.htm">2024年本科生暑期实践通知</a><span>2024-07-08</span></li>
</ul>
<a href="/list/3.htm">下一页</a>
</body></html>`;

test("抽条目：标题、链接、就近日期", () => {
  const items = parseListPage(PAGE1, "https://example.edu/list/1.htm");
  assert.equal(items.length, 4);
  assert.equal(items[0]!.title, "关于2024年秋季学期本科生选课的通知");
  assert.equal(items[0]!.url, "https://example.edu/info/1001.htm");
  assert.equal(items[0]!.date, "2024-08-28");
});

test("识别「下一页」", () => {
  assert.equal(findNextPage(PAGE1, "https://example.edu/list/1.htm"), "https://example.edu/list/2.htm");
  assert.equal(findNextPage("<a href='/x'>其他</a>", "https://example.edu/list/1.htm"), undefined);
});

function mockPages(pages: Record<string, string>) {
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    const html = pages[url];
    if (!html) return new Response("not found", { status: 404 });
    return new Response(html, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } });
  }) as typeof fetch;
  return () => { globalThis.fetch = original; };
}

const ctx = { workspace: ".", sessionId: "s" };

test("翻页 + 关键词 + 日期范围：只数符合条件的条目", async () => {
  const restore = mockPages({
    "https://example.edu/list/1.htm": PAGE1,
    "https://example.edu/list/2.htm": PAGE2,
  });
  try {
    const result = await enumerateListTool.run(
      {
        url: "https://example.edu/list/1.htm",
        match: "本科",
        from: "2024-08-01",
        to: "2024-09-30",
      },
      ctx,
    );
    assert.equal(result.ok, true);
    // 命中：1001(08-28)、1002(09-02)、1005(08-05)；排除 1003(研究生)、1004(10-09)、1006(07-08)
    assert.match(result.content, /共 3 条/);
    assert.match(result.content, /2024-08-28/);
    assert.match(result.content, /2024-09-02/);
    assert.match(result.content, /2024-08-05/);
    assert.doesNotMatch(result.content, /研究生开题/);
    assert.doesNotMatch(result.content, /2024-10-09/);
  } finally { restore(); }
});

test("没有命中时明确说 0 条", async () => {
  const restore = mockPages({ "https://example.edu/list/1.htm": PAGE1 });
  try {
    const result = await enumerateListTool.run(
      { url: "https://example.edu/list/1.htm", match: "根本不存在", from: "2024-08-01", to: "2024-09-30" },
      ctx,
    );
    assert.equal(result.ok, true);
    assert.match(result.content, /没有符合条件的条目|共 0 条/);
  } finally { restore(); }
});

test("非 http 地址直接报错", async () => {
  const result = await enumerateListTool.run({ url: "ftp://x" }, ctx);
  assert.equal(result.ok, false);
});