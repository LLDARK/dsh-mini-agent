/**
 * 爬虫口径（crawler profile）与跑分口径必须一致：
 * 本地交互是跑分预演，工具面/预算/门禁都不能漂。
 */
import assert from "node:assert/strict";
import test from "node:test";

import { createBenchRegistry } from "../src/core/bench/run";
import { CRAWLER_PROFILE, CRAWLER_TOOLS, createCrawlerRegistry } from "../src/core/crawler-profile";
import { createDefaultRegistry } from "../src/core/tools";

const namesOf = (registry: ReturnType<typeof createCrawlerRegistry>) =>
  registry.schemas().map((schema) => schema.name).sort();

test("交互与跑分工具面一致，唯一差异是跑分侧不含 render_page", () => {
  const interactive = namesOf(createCrawlerRegistry());
  const bench = namesOf(createBenchRegistry());
  assert.deepEqual(bench, interactive.filter((name) => name !== "render_page"), "除 render_page 外必须一致");
  assert.deepEqual(interactive, [...CRAWLER_TOOLS].sort());
  assert.equal(bench.includes("render_page"), false, "跑分侧不暴露 render_page");
  assert.equal(interactive.includes("render_page"), true, "交互侧仍可用 render_page");
});

test("默认不暴露 image_search / web_fetch / list_dir，但仍可按需开启", () => {
  const defaults = namesOf(createCrawlerRegistry());
  for (const tool of ["image_search", "web_fetch", "list_dir"]) {
    assert.equal(defaults.includes(tool), false, `${tool} 不应默认暴露`);
  }
  const opened = namesOf(createCrawlerRegistry({ allow: ["image_search", "web_fetch", "list_dir"] }));
  for (const tool of ["image_search", "web_fetch", "list_dir"]) {
    assert.equal(opened.includes(tool), true, `${tool} 应可显式开启`);
  }
  // 旧的全量注册表仍然保留这些工具
  const legacy = createDefaultRegistry().schemas().map((schema) => schema.name);
  for (const tool of ["image_search", "web_fetch", "list_dir"]) {
    assert.equal(legacy.includes(tool), true, `代码里必须保留 ${tool}`);
  }
});

test("预算与 bench 一致；门禁/交付物按交互口径（跑分在 bench/run.ts 显式覆盖）", () => {
  assert.equal(CRAWLER_PROFILE.maxInputTokens, 100_000);
  assert.equal(CRAWLER_PROFILE.keepRecentMessages, 16);
  assert.equal(CRAWLER_PROFILE.maxTurns, 24);
  assert.equal(CRAWLER_PROFILE.searchBudget, 24);
  assert.equal(CRAWLER_PROFILE.toolFreeGuard, false);
  assert.equal(CRAWLER_PROFILE.rejectGiveUp, false);
  assert.equal(CRAWLER_PROFILE.deliverables, true);
});