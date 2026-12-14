/**
 * fetch_page 的中文编码回归测试。
 *
 * 缺陷：正文一律 `buffer.toString("utf8")`，GBK/GB18030 页面会整页乱码，
 * 数字、单位、中文专有名词全部丢失，而模型不知道是编码问题。
 */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { decodeHtml, fetchPageTool, sniffCharset } from "../src/core/tools/fetch-page";

/** GBK 编码的「上市开支」 */
const GBK_MARK = Buffer.from([0xc9, 0xcf, 0xca, 0xd0, 0xbf, 0xaa, 0xd6, 0xa7]);

function gbkPage(): Buffer {
  return Buffer.concat([
    Buffer.from('<html><head><meta charset="gbk"><title>report</title></head><body><p>', "latin1"),
    GBK_MARK,
    Buffer.from(" 573.3 </p></body></html>", "latin1"),
  ]);
}

function utf8Page(): Buffer {
  return Buffer.from('<html><head><meta charset="utf-8"><title>财报</title></head><body><p>上市开支 573.3</p></body></html>', "utf8");
}

test("sniffCharset：content-type 优先，其次 meta charset，再其次 http-equiv", () => {
  assert.equal(sniffCharset("<html>", "text/html; charset=GBK"), "gbk");
  assert.equal(sniffCharset('<meta charset="gb2312">', "text/html"), "gb2312");
  assert.equal(
    sniffCharset('<meta http-equiv="Content-Type" content="text/html; charset=gb18030">', "text/html"),
    "gb18030",
  );
  assert.equal(sniffCharset("<html>", "text/html"), "");
});

test("GBK 页面能解出中文与数字", () => {
  const decoded = decodeHtml(gbkPage(), "text/html; charset=gbk");
  assert.equal(decoded.charset, "gbk");
  assert.equal(decoded.suspicious, false);
  assert.match(decoded.html, /上市开支/);
  assert.match(decoded.html, /573\.3/);
});

test("UTF-8 页面行为不变", () => {
  const decoded = decodeHtml(utf8Page(), "text/html; charset=utf-8");
  assert.equal(decoded.charset, "utf-8");
  assert.equal(decoded.suspicious, false);
  assert.match(decoded.html, /上市开支 573\.3/);
  assert.match(decoded.html, /财报/);
});

test("声明错误（实际 UTF-8 却声明 GBK）时按字节走，不比原来更糟", () => {
  const page = Buffer.from('<html><head><meta charset="gbk"></head><body>上市开支 573.3</body></html>', "utf8");
  const decoded = decodeHtml(page, "text/html");
  // 字节本身合法 UTF-8 → 忽略错误声明
  assert.equal(decoded.charset, "utf-8");
  assert.match(decoded.html, /上市开支 573\.3/);
  assert.doesNotMatch(decoded.html, /\uFFFD/);
});

test("未知编码标签时回退 UTF-8 并标记可疑", () => {
  const decoded = decodeHtml(gbkPage(), "text/html; charset=x-unknown-charset");
  assert.equal(decoded.charset, "utf-8(fallback)");
  assert.equal(decoded.suspicious, true);
});

test("fetch_page 抓 GBK 页面时带回中文正文并标注编码", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(gbkPage(), {
      status: 200,
      headers: { "content-type": "text/html; charset=gbk" },
    })) as typeof fetch;

  try {
    const workspace = mkdtempSync(join(tmpdir(), "fetch-charset-"));
    const result = await fetchPageTool.run(
      { url: "https://example.com/report.html" },
      { workspace, sessionId: "s_test" },
    );
    assert.equal(result.ok, true);
    assert.match(result.content, /ENCODING: gbk/, "应标注实际使用的编码");
    assert.match(result.content, /上市开支/, "中文不能乱码");
    assert.match(result.content, /573\.3/);
    assert.match(result.content, /STATUS: 200/);
  } finally {
    globalThis.fetch = original;
  }
});
test("截断时给出「返回 N / 共 M / 下一步」的可执行提示", async () => {
  const original = globalThis.fetch;
  const longHtml = `<html><head><meta charset="utf-8"><title>长文</title></head><body><p>${"正".repeat(5000)}</p></body></html>`;
  globalThis.fetch = (async () =>
    new Response(Buffer.from(longHtml, "utf8"), {
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8" },
    })) as typeof fetch;

  try {
    const workspace = mkdtempSync(join(tmpdir(), "trunc-"));
    const result = await fetchPageTool.run(
      { url: "https://example.com/long.html", max_chars: 300 },
      { workspace, sessionId: "s_test" },
    );
    assert.equal(result.ok, true);
    assert.match(result.content, /\[截断\]/, "要有明确标记");
    assert.match(result.content, /当前只返回前 300 字符/, "要说明返回多少");
    assert.match(result.content, /原文共 \d+ 字符/, "要说明原文总量");
    assert.match(result.content, /把 max_chars 调大后重抓/, "要给出下一步动作");
    assert.match(result.content, /不要凭记忆补全/, "要禁止凭记忆补全");
    assert.match(result.content, /CHARS: \d+/, "HTML 路径也要带正文字符数");
  } finally {
    globalThis.fetch = original;
  }
});

test("未截断时没有截断提示", async () => {
  const original = globalThis.fetch;
  const shortHtml = `<html><head><meta charset="utf-8"><title>短文</title></head><body><p>${"正".repeat(50)}</p></body></html>`;
  globalThis.fetch = (async () =>
    new Response(Buffer.from(shortHtml, "utf8"), {
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8" },
    })) as typeof fetch;

  try {
    const workspace = mkdtempSync(join(tmpdir(), "trunc2-"));
    const result = await fetchPageTool.run(
      { url: "https://example.com/short.html", max_chars: 3000 },
      { workspace, sessionId: "s_test" },
    );
    assert.doesNotMatch(result.content, /\[截断\]/);
  } finally {
    globalThis.fetch = original;
  }
});
