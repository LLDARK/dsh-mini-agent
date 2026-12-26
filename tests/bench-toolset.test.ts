import assert from "node:assert/strict";
import test from "node:test";

import { selectBenchCoreTools } from "../src/core/bench/toolset";

test("纯问答：只给 web_search + fetch_page", () => {
  assert.deepEqual(selectBenchCoreTools("Who was the first person to win two Nobel Prizes?"), [
    "web_search",
    "fetch_page",
  ]);
});

test("要产物：加 read_file + write_file", () => {
  const tools = selectBenchCoreTools("把结果整理成 answer.md 并保存");
  assert.ok(tools.includes("write_file"));
  assert.ok(tools.includes("read_file"));
});

test("名单/统计/表格类：加 crawl_site + crawl_status", () => {
  const tools = selectBenchCoreTools("统计该学院 2024 年发布的所有本科生通知有多少条");
  assert.ok(tools.includes("crawl_site"));
  assert.ok(tools.includes("crawl_status"));
});

test("提到 YouTube：加 youtube", () => {
  const tools = selectBenchCoreTools("YouTube 频道 @NGCTaiwan 播放量最高的视频");
  assert.ok(tools.includes("youtube"));
});

test("纯问答不会外露 crawl_site / write_file（走 load_tools）", () => {
  const tools = selectBenchCoreTools("Where is the Eiffel Tower?");
  assert.equal(tools.includes("crawl_site"), false);
  assert.equal(tools.includes("write_file"), false);
});
test("题面带图片附件：一开始就给 ocr + view_image", () => {
  const tools = selectBenchCoreTools("请看 ![附件 1](https://example.com/a.png) 里写了什么");
  assert.ok(tools.includes("ocr"));
  assert.ok(tools.includes("view_image"), "图片题不应还靠 load_tools 才拿到 view_image");
});
