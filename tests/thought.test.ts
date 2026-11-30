import assert from "node:assert/strict";
import test from "node:test";

import { foldThought } from "../src/cli/ui";

test("简单问题的思考原样显示，不该被折叠", () => {
  const lines = foldThought("用户问 1+1，直接答 2。");
  assert.deepEqual(lines, ["用户问 1+1，直接答 2。"]);
});

test("中文句号也要断句（句号后没有空格）", () => {
  const lines = foldThought("先看问题。这是个算术题。不需要工具。");
  assert.deepEqual(lines, ["先看问题。", "这是个算术题。", "不需要工具。"]);
});

test("超长思考只留头尾，中间折成一行提示", () => {
  const long = Array.from({ length: 12 }, (_, i) => `第${i + 1}步的推理。`).join("");
  const lines = foldThought(long);
  // 默认 head 3 + 折叠提示 1 行 + tail 1
  assert.equal(lines.length, 5);
  assert.equal(lines[0], "第1步的推理。");
  assert.match(lines[3]!, /另有 8 句推理，已折叠/);
  assert.equal(lines.at(-1), "第12步的推理。");
});

test("思考里的 URL 不能被断句切开", () => {
  const lines = foldThought("要打开 https://example.com/s?keyword=abc 看看。");
  assert.ok(
    lines.some((line) => line.includes("https://example.com/s?keyword=abc")),
    "半角问号参与切分会把链接截断",
  );
});
