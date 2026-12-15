/**
 * 搜索结果的来源分级标注（中性信息，不改排序）。
 */
import assert from "node:assert/strict";
import test from "node:test";

import { classifySource, formatHit } from "../src/core/tools/web-search";

const CASES: Array<[string, string]> = [
  // [二手]：百科、问答、聚合
  ["https://baike.baidu.com/item/x/1", "[二手]"],
  ["https://wapbaike.baidu.com/item/x", "[二手]"],
  ["https://zhidao.baidu.com/question/1.html", "[二手]"],
  ["https://tieba.baidu.com/p/1", "[二手]"],
  ["https://zh.wikipedia.org/wiki/X", "[二手]"],
  ["https://www.zhihu.com/question/123", "[二手]"],
  ["https://so.com/s?q=x", "[二手]"],
  ["https://www.douban.com/group/topic/1", "[二手]"],
  // [官方]：学校/政府，以及个人账号页
  ["https://www.tsinghua.edu.cn/info/1", "[官方]"],
  ["https://www.beijing.gov.cn/", "[官方]"],
  ["https://x.com/someone/status/123", "[官方]"],
  ["https://twitter.com/someone/status/1", "[官方]"],
  ["https://weibo.com/u/123456", "[官方]"],
  ["https://www.zhihu.com/people/someone/answers", "[官方]"],
  // [媒体]
  ["https://news.qq.com/rain/a/1", "[媒体]"],
  ["https://www.thepaper.cn/newsDetail_forward_1", ""],
  ["https://example.com/news/2026/01/01/x.html", "[媒体]"],
  // 不打标签：视频页、企业官网、博客
  ["https://www.bilibili.com/video/BV1xx", ""],
  ["https://www.minimax.io/news", ""],
  ["https://prnewswire.com/news-releases/x", ""], // 路径是 news-releases，不匹配 /news/，按规则不标注
  ["https://someone.github.io/post", ""],
];

test("来源分级：二手 / 官方 / 媒体 / 不标注", () => {
  for (const [url, expected] of CASES) {
    assert.equal(classifySource(url), expected, url);
  }
});

test("B 站视频页不标任何等级（视频页 ≠ 本人账号）", () => {
  assert.equal(classifySource("https://www.bilibili.com/video/BV1z86FBPEr3"), "");
});

test("格式：标签放标题行开头，其余字段不变", () => {
  const line = formatHit(1, {
    url: "https://zhidao.baidu.com/question/1.html",
    title: "某问答",
    backend: "tavily",
    snippet: "摘要内容",
  });
  assert.match(line, /^\[1\] \[二手\] 某问答\nURL: /);
  assert.match(line, /摘要: 摘要内容/);

  const plain = formatHit(2, { url: "https://www.bilibili.com/video/BV1", title: "视频", backend: "tavily", snippet: "x" });
  assert.match(plain, /^\[2\] 视频\nURL: /, "判不出等级时标题前不加多余字符");
});
test("搜索条数钳位：默认 5、上限 10、下限 1", async () => {
  const { clampSearchCount } = await import("../src/core/tools/web-search");
  assert.equal(clampSearchCount(undefined), 5, "缺省 5");
  assert.equal(clampSearchCount(20), 10, "count=20 应被钳到 10");
  assert.equal(clampSearchCount(0), 1, "count=0 应被钳到 1");
  assert.equal(clampSearchCount(3), 3);
  assert.equal(clampSearchCount("abc"), 5, "非法值回落默认");
  assert.equal(clampSearchCount(7.9), 7, "取整");
});
