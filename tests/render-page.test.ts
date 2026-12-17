/**
 * render_page：无头浏览器渲染 + 正文提取。
 */
import assert from "node:assert/strict";
import test from "node:test";

import { findBrowser, htmlToReadable } from "../src/core/tools/render-page";

test("去掉脚本与样式，保留可见文本", () => {
  const html = `<html><head><style>.a{color:red}</style><script>var x=1</script></head>
    <body><h1>标题</h1><p>正文 内容</p></body></html>`;
  const text = htmlToReadable(html);
  assert.match(text, /标题/);
  assert.match(text, /正文 内容/);
  assert.doesNotMatch(text, /var x=1/, "脚本要去掉");
  assert.doesNotMatch(text, /color:red/, "样式要去掉");
});

test("保留 JSON 状态块（抖音/知乎的数据常在这里）", () => {
  const html = `<html><body><p>页面</p>
    <script id="RENDER_DATA" type="application/json">%7B%22a%22%3A1%7D</script>
    </body></html>`;
  const text = htmlToReadable(html);
  assert.match(text, /\[RENDER_DATA\]/);
  assert.match(text, /"a":1/, "URL 编码的状态块要解码");
});

test("实体转义还原", () => {
  assert.match(htmlToReadable("<p>a&amp;b &lt;x&gt; 1&nbsp;2</p>"), /a&b <x> 1 2/);
});

test("能找到本机浏览器（Windows 上通常有 Edge）", () => {
  const browser = findBrowser();
  if (process.platform === "win32") {
    assert.ok(browser, "Windows 上应能找到 Edge 或 Chrome");
    assert.match(browser!, /(msedge|chrome)\.exe$/i);
  } else {
    assert.equal(browser, undefined);
  }
});

test("非 http 地址直接拒绝", async () => {
  const { renderPageTool } = await import("../src/core/tools/render-page");
  const result = await renderPageTool.run({ url: "ftp://x" }, { workspace: ".", sessionId: "s" });
  assert.equal(result.ok, false);
});