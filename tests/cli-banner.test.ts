/**
 * 启动横幅：显示的配置必须与当前 profile 一致，不能写死。
 */
import assert from "node:assert/strict";
import test from "node:test";

import { bannerLines, profileLine } from "../src/cli/ui";
import { CRAWLER_PROFILE } from "../src/core/crawler-profile";

const BASE = {
  version: "0.1",
  model: "deepseek:test",
  workspace: "C:/w",
  maxTurns: 20,
  backends: "fusion",
};

const strip = (text: string): string => text.replace(/\u001b\[[0-9;]*m/g, "");

test("crawler 口径：横幅显示 profile 名与预算", () => {
  const text = strip(bannerLines({ ...BASE, profile: "crawler" }).join("\n"));
  assert.match(text, /配置/);
  assert.match(text, /crawler · 20 轮/);
  assert.match(text, new RegExp(`${Math.round(CRAWLER_PROFILE.maxInputTokens / 1000)}k/${CRAWLER_PROFILE.keepRecentMessages}/${CRAWLER_PROFILE.searchBudget}`));
});

test("default 口径：横幅显示宽松交互，不显示跑分预算", () => {
  const text = strip(bannerLines({ ...BASE, profile: "default" }).join("\n"));
  assert.match(text, /default · 宽松交互/);
  assert.doesNotMatch(text, /100k\/16\/24/);
});

test("profileLine 从参数读取名称，不依赖全局状态", () => {
  assert.match(profileLine({ profile: "crawler", maxTurns: 20 }), /^crawler · 20 轮/);
  assert.equal(profileLine({ profile: "default", maxTurns: 20 }), "default · 宽松交互");
});