/**
 * fetch_page 的「命中段保留」：长文不再只给前 N 字符。
 */
import assert from "node:assert/strict";
import test from "node:test";

import { clipWithFocus, focusNotice } from "../src/core/tools/excerpt";

function body(paragraphs: string[]): string {
  return paragraphs.join("\n\n");
}

const LONG = body([
  "开头段落：这篇文章介绍某个主题的概况，与问题关系不大。".repeat(6),
  "中间段落：这里提到了关键实体 Alpha 与相关背景。".repeat(6),
  "填充段落：更多无关的叙述内容，用来把长度撑起来。".repeat(20),
  "后段：数据附录里写着 Beta 的具体数值。".repeat(6),
  "结尾段落：版权声明与免责声明。".repeat(4),
]);

test("长文：命中关键词的段落会被保留（即使在中后部）", () => {
  const excerpt = clipWithFocus(LONG, ["Beta"], 800);
  assert.ok(excerpt, "超长文本应触发截断");
  assert.match(excerpt!.text, /Beta/, "命中段落必须在返回内容里");
  assert.ok(excerpt!.text.length <= 800, "总长度必须受 maxChars 约束");
  assert.ok(excerpt!.hitParagraphs.length >= 1, "应记录命中段号");
});

test("长文：没有命中时退化为开头 + 结尾", () => {
  const excerpt = clipWithFocus(LONG, ["完全不存在的词"], 600);
  assert.ok(excerpt);
  assert.equal(excerpt!.hitParagraphs.length, 0);
  assert.match(excerpt!.text, /开头段落/, "保留开头");
  assert.match(excerpt!.text, /结尾段落/, "保留结尾");
});

test("短文本不截断", () => {
  assert.equal(clipWithFocus("很短的一段话", ["Alpha"], 3000), undefined);
});

test("截断说明包含命中段与未返回字符数", () => {
  const excerpt = clipWithFocus(LONG, ["Beta"], 800)!;
  const notice = focusNotice(LONG.length, excerpt);
  assert.match(notice, /\[截断\]/);
  assert.match(notice, /原文共 \d+ 字符/);
  assert.match(notice, /命中段 \d+ 处/);
  assert.match(notice, /未返回 \d+ 字符/);
  assert.match(notice, /不要凭记忆补全/);
});