/**
 * 交付物识别的回归测试。
 *
 * 这几组用例来自真实翻车现场：用户要"视频链接/图片链接/文件"，模型却回了一段说明。
 * 只要识别或校验退化成特例判断，这里就会红。
 */
import assert from "node:assert/strict";
import test from "node:test";

import { buildSearchLinks, delivered, detectDeliverables, extractKeywords } from "../src/core/agent-loop";

test("要链接：原视频、出处这类说法必须识别成 link", () => {
  assert.deepEqual(detectDeliverables("喝大水，练薄肌，睡大觉理论原版视频链接"), ["link"]);
  assert.deepEqual(detectDeliverables("这个梗的出处发我"), ["link"]);
  assert.deepEqual(detectDeliverables("在哪儿能看到原片"), ["link"]);
  assert.deepEqual(detectDeliverables("give me the url please"), ["link"]);
});

test("要文件：保存/整理成文件识别成 file，顺带要链接时两者都要", () => {
  assert.deepEqual(detectDeliverables("把要点整理成一份笔记保存成文件"), ["file"]);
  assert.deepEqual(detectDeliverables("导出成文件，再给我能直接点开的链接"), ["file", "link"]);
});

test("要图片：表情包 / gif / 动图识别成 image，同时要地址时也含 link", () => {
  assert.deepEqual(detectDeliverables("给我奶娃闪身步的gif图片链接"), ["image", "link"]);
  assert.deepEqual(detectDeliverables("来个猫猫表情包"), ["image"]);
});

test("普通问答不能被误判成交付任务", () => {
  assert.deepEqual(detectDeliverables("1+1等于几"), []);
  assert.deepEqual(detectDeliverables("读取 data.txt 并告诉我有几行"), []);
  assert.deepEqual(detectDeliverables("介绍一下 DeepSeek V4.1 Flash"), []);
  assert.deepEqual(detectDeliverables("帮我搜一下最近的新闻"), []);
});

test("交付校验：有地址才算 link 交付，只有描述不算", () => {
  assert.equal(delivered("link", "这是它的出处 https://www.bilibili.com/video/BV1xx", []), true);
  assert.equal(delivered("link", "这套理论来自抖音博主长安二球，2026 年 9 月底发布。", []), false);
});

test("交付校验：图片必须是真的图片直链", () => {
  assert.equal(delivered("image", "直链：https://x.com/a.gif?w=200", []), true);
  assert.equal(delivered("image", "在 https://www.bilibili.com 上能搜到", []), false);
});

test("交付校验：文件必须真的落盘", () => {
  assert.equal(delivered("file", "已保存到 notes/a.md", []), false);
  assert.equal(delivered("file", "见文件", [{ path: "notes/a.md", url: "file:///C:/a.md" }]), true);
});

test("兜底搜索入口：关键词要剥掉指令词，地址里不能留空格", () => {
  const keyword = extractKeywords("喝大水，练薄肌，睡大觉理论原版视频链接");
  assert.ok(!keyword.includes("链接"), `关键词不该带指令词：${keyword}`);
  assert.ok(keyword.includes("喝大水"));

  const links = buildSearchLinks("喝大水，练薄肌，睡大觉理论原版视频链接");
  assert.ok(links.length > 0);
  // 兜底入口是「帮你找到」，不是「给你一堆搜索页」——多了就是噪声
  assert.ok(links.length <= 2, `兜底入口最多 2 个，实际 ${links.length} 个`);
  for (const link of links) {
    assert.match(link.url, /^https:\/\//);
    assert.ok(!/\s/.test(link.url), `地址里不能有空格：${link.url}`);
  }
});
