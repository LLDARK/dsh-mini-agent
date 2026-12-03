/**
 * 原图交付链路的回归测试。
 *
 * 覆盖三件容易退化的事：
 *   1. 中文图片搜索能解析百度图片（而不是把 Bing 的无关结果当答案）；
 *   2. fetch_page 能从文章 HTML 里拿到图片直链；
 *   3. 「原图链接」的交付判定认图片 CDN 地址，且不会把平台搜索页当成图片。
 */
import assert from "node:assert/strict";
import test from "node:test";

import { delivered, detectDeliverables, looksLikeImageUrl } from "../src/core/agent-loop";
import { extractImageUrls } from "../src/core/tools/fetch-page";
import { parseBaiduImageItems } from "../src/core/tools/image-search";

test("原图链接被识别为 image + link 交付物", () => {
  assert.deepEqual(detectDeliverables("给我巴黎世家风格西游记的原图链接"), ["image", "link"]);
  assert.deepEqual(detectDeliverables("这张表情包的原图"), ["image"]);
});

test("图片 CDN 地址即使没有 .jpg 后缀也算图片直链", () => {
  const imageUrls = [
    "https://img2.baidu.com/it/u=1273163620,3695470797&fm=253&fmt=auto&app=120&f=JPEG?w=720&h=747",
    "https://img.jiemian.com/jiemian/original/20181018/15398363217558400.jpg",
    "https://mmbiz.qpic.cn/sz_mmbiz_jpg/abc/0?wx_fmt=jpeg",
    "https://n.sinaimg.cn/sinakd20112/213/w2048h1365/20230322/abc.jpg",
    "https://pic1.zhimg.com/v2-a69b993b2db8f21ac883d6fae0d4a43e_720w.gif",
    "https://i1.hdslb.com/bfs/archive/b20d61239c008edf3eef005933bd0a6d1be7b037.jpg@1200w_630h",
  ];
  for (const url of imageUrls) {
    assert.equal(looksLikeImageUrl(url), true, url);
  }

  assert.equal(looksLikeImageUrl("https://www.douyin.com/search/巴黎世家"), false);
  assert.equal(looksLikeImageUrl("https://www.xiaohongshu.com/explore"), false);
  assert.equal(looksLikeImageUrl("https://m.jiemian.com/article/2547544.html"), false);
});

test("最终回答只有平台搜索页时，图片交付不算完成", () => {
  const platformOnly = [
    "可以到这里找：https://search.bilibili.com/all?keyword=巴黎世家",
    "https://www.douyin.com/search/巴黎世家",
  ].join("\n");
  assert.equal(delivered("image", platformOnly, []), false);

  const withBaiduImage =
    "原图直链：https://img2.baidu.com/it/u=1273163620,3695470797&fm=253&fmt=auto&app=120&f=JPEG?w=720&h=747";
  assert.equal(delivered("image", withBaiduImage, []), true);
});

test("百度图片 JSON 解析：标题、中图直链、尺寸、引擎", () => {
  const hits = parseBaiduImageItems(
    [
      {
        middleURL: "https://img2.baidu.com/it/u=1,2&fm=253&fmt=auto&f=JPEG?w=720&h=747",
        fromPageTitleEnc: "剧照,垮垮的衣服,打上balenciaga（巴黎世家）品牌logo后",
        width: 720,
        height: 747,
        replaceUrl: [{ FromURL: "http://whb.cn/zhuzhan/xinwen/20181017/218366.html" }],
      },
      {
        thumbURL: "https://img1.baidu.com/it/u=3,4&fm=253",
        fromPageTitle: "<em>西游记</em> 时尚大片",
        width: 500,
        height: 500,
      },
      { middleURL: "data:image/png;base64,xxx" },
      { middleURL: "" },
    ],
    10,
  );

  assert.equal(hits.length, 2);
  assert.equal(hits[0]!.engine, "baidu");
  assert.match(hits[0]!.title, /balenciaga/i);
  assert.equal(hits[0]!.size, "720x747");
  assert.match(hits[0]!.imageUrl, /^https:\/\/img2\.baidu\.com\/it\/u=/);
  assert.equal(hits[0]!.pageUrl, "http://whb.cn/zhuzhan/xinwen/20181017/218366.html");
  assert.match(hits[1]!.title, /西游记/);
  assert.equal(hits[1]!.engine, "baidu");
});

test("fetch_page 提取 og:image / data-src / srcset，过滤 logo 和图标", () => {
  const html = `
    <html><head>
      <meta property="og:image" content="/cover.jpg">
      <meta name="twitter:image" content="https://cdn.example.com/card.png">
    </head><body>
      <img src="data:image/gif;base64,xxx">
      <img data-src="/photo-a.jpg" width="800" height="600">
      <img src="/static/logo.png">
      <img srcset="/small.jpg 1x, /large.jpg 2x">
      <img src="/icon.png" width="32" height="32">
      <img data-original="https://cdn.example.com/pic.webp?x=1">
      <img src="/spacer.gif" width="1" height="1">
    </body></html>
  `;

  assert.deepEqual(extractImageUrls(html, "https://example.com/post/1"), [
    "https://example.com/cover.jpg",
    "https://cdn.example.com/card.png",
    "https://example.com/photo-a.jpg",
    "https://example.com/large.jpg",
    "https://cdn.example.com/pic.webp?x=1",
  ]);
});