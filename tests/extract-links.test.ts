/**
 * extract_links 回归测试：解析、过滤、上限、失败结构化。
 */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { extractLinksTool, parseLinks } from "../src/core/tools/extract-links";

const HTML = `
<html><body>
  <a href="/relative/a.html">相对链接 A</a>
  <a href="https://other.example/b.html">绝对链接 B</a>
  <a href="/relative/a.html">重复 A</a>
  <a href="javascript:void(0)">脚本</a>
  <a href="mailto:x@y.com">邮件</a>
  <a href="#anchor">锚点</a>
  <a href="https://other.example/paper.pdf">论文 PDF</a>
</body></html>`;

test("相对转绝对、按 URL 去重、过滤非 http 协议", () => {
  const links = parseLinks(HTML, "https://site.example/dir/page.html");
  assert.equal(links.length, 3);
  assert.equal(links[0]!.url, "https://site.example/relative/a.html");
  assert.equal(links[1]!.url, "https://other.example/b.html");
  assert.equal(links[2]!.url, "https://other.example/paper.pdf");
  assert.equal(links[0]!.text, "相对链接 A");
});

test("same_host_only 只保留同主机", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(HTML, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } })) as typeof fetch;
  try {
    const ctx = { workspace: mkdtempSync(join(tmpdir(), "links-")), sessionId: "s" };
    const result = await extractLinksTool.run(
      { url: "https://site.example/dir/page.html", same_host_only: true },
      ctx,
    );
    assert.equal(result.ok, true);
    assert.match(result.content, /SAME_HOST_ONLY: true/);
    assert.match(result.content, /https:\/\/site\.example\/relative\/a\.html/);
    assert.doesNotMatch(result.content, /other\.example/);
  } finally {
    globalThis.fetch = original;
  }
});

test("keyword 同时匹配锚文本与 URL", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(HTML, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } })) as typeof fetch;
  try {
    const ctx = { workspace: mkdtempSync(join(tmpdir(), "links-")), sessionId: "s" };
    const byText = await extractLinksTool.run({ url: "https://site.example/x", keyword: "绝对" }, ctx);
    assert.match(byText.content, /other\.example\/b\.html/);
    assert.doesNotMatch(byText.content, /relative\/a\.html/);

    const byUrl = await extractLinksTool.run({ url: "https://site.example/x", keyword: "pdf" }, ctx);
    assert.match(byUrl.content, /paper\.pdf/);
    assert.doesNotMatch(byUrl.content, /b\.html/);
  } finally {
    globalThis.fetch = original;
  }
});

test("max_links 生效且有上限", async () => {
  const original = globalThis.fetch;
  const many = `<html><body>${Array.from({ length: 30 }, (_, i) => `<a href="/p/${i}.html">第${i}条</a>`).join("")}</body></html>`;
  globalThis.fetch = (async () =>
    new Response(many, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } })) as typeof fetch;
  try {
    const ctx = { workspace: mkdtempSync(join(tmpdir(), "links-")), sessionId: "s" };
    const result = await extractLinksTool.run({ url: "https://site.example/x", max_links: 3 }, ctx);
    assert.equal(result.ok, true);
    assert.match(result.content, /LINKS: 30（仅列前 3 条）/);
    const items = result.content.split("\n").filter((line) => /^\d+\. /.test(line));
    assert.equal(items.length, 3);
  } finally {
    globalThis.fetch = original;
  }
});

test("403 返回结构化失败，不抛异常", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (async () => new Response("blocked", { status: 403 })) as typeof fetch;
  try {
    const ctx = { workspace: mkdtempSync(join(tmpdir(), "links-")), sessionId: "s" };
    const result = await extractLinksTool.run({ url: "https://blocked.example/x" }, ctx);
    assert.equal(result.ok, false);
    assert.match(result.content, /HTTP 403/);
    assert.match(result.content, /fetch_page/);
  } finally {
    globalThis.fetch = original;
  }
});

test("非法 URL 直接返回失败", async () => {
  const ctx = { workspace: mkdtempSync(join(tmpdir(), "links-")), sessionId: "s" };
  const result = await extractLinksTool.run({ url: "ftp://x" }, ctx);
  assert.equal(result.ok, false);
  assert.match(result.content, /http\/https/);
});