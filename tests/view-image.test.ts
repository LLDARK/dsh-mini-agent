/**
 * view_image：把网页里的图片真正交给模型看。
 */
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { viewImageTool } from "../src/core/tools/view-image";

const PNG_1PX = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

function mockImage(status: number, contentType: string, body: Buffer = PNG_1PX) {
  const original = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(body, { status, headers: { "content-type": contentType } })) as typeof fetch;
  return () => { globalThis.fetch = original; };
}

const ctx = () => ({ workspace: mkdtempSync(join(tmpdir(), "viewimg-")), sessionId: "s" });

test("下载图片：返回 data URI 并落盘", async () => {
  const restore = mockImage(200, "image/png");
  try {
    const context = ctx();
    const result = await viewImageTool.run({ url: "https://example.com/chart.png" }, context);
    assert.equal(result.ok, true);
    const images = result.meta?.images as string[];
    assert.equal(images.length, 1);
    assert.match(images[0]!, /^data:image\/png;base64,/);
    assert.deepEqual(readdirSync(join(context.workspace, ".attachments")).length, 1, "图片应落盘到 .attachments");
  } finally { restore(); }
});

test("非图片内容被拒绝", async () => {
  const restore = mockImage(200, "text/html");
  try {
    const result = await viewImageTool.run({ url: "https://example.com/page" }, ctx());
    assert.equal(result.ok, false);
    assert.match(result.content, /不是图片/);
  } finally { restore(); }
});

test("HTTP 失败时给出原因，且不返回图片", async () => {
  const restore = mockImage(403, "image/png");
  try {
    const result = await viewImageTool.run({ url: "https://example.com/x.png" }, ctx());
    assert.equal(result.ok, false);
    assert.match(result.content, /403/);
    assert.equal(result.meta, undefined);
  } finally { restore(); }
});

test("最多看 3 张，多余的忽略", async () => {
  const restore = mockImage(200, "image/png");
  try {
    const urls = ["https://a/1.png", "https://a/2.png", "https://a/3.png", "https://a/4.png"];
    const result = await viewImageTool.run({ urls }, ctx());
    assert.equal(result.ok, true);
    assert.equal((result.meta?.images as string[]).length, 3);
  } finally { restore(); }
});

test("空参数直接报错", async () => {
  const result = await viewImageTool.run({}, ctx());
  assert.equal(result.ok, false);
  assert.match(result.content, /不能为空/);
});