/**
 * bench 提示词的契约测试。
 *
 * 提示词本身就是策略实现，改动容易悄悄失效（规则被删、措辞被改写），
 * 这里把「必须存在的规则」钉死，防止回退。
 */
import assert from "node:assert/strict";
import test from "node:test";

import { buildBenchPrompt } from "../src/core/bench/prompt";

function prompt(): string {
  return buildBenchPrompt({
    workspace: "/w",
    tools: [],
    maxTurns: 12,
    model: "test-model",
    searchBudget: 16,
  });
}

test("人物属性题：一手/二手定义写清楚", () => {
  const text = prompt();
  assert.match(text, /## 人物属性类任务/, "应有独立小节");
  assert.match(text, /本人主页 \/ 本人实名社交账号 \/ 本人出镜的访谈 \/ 学校官方页 = 一手/);
  assert.match(text, /百科、知道、问答、聚合页、转载 = 二手/);
  assert.match(text, /冲突时一手优先/);
});

test("人物属性题：冲突与仅二手时的输出格式写死", () => {
  const text = prompt();
  assert.match(text, /只有二手\*\*时标注来源/);
  assert.match(text, /据二手来源/);
  assert.match(text, /不要写成一手结论/);
});

test("人物属性题：关键词保留与反确认偏误", () => {
  const text = prompt();
  assert.match(text, /学士、本科、硕士、博士/);
  assert.match(text, /看到冲突说法后不要只搜想印证的那一种/);
});

test("自检清单已合并进答案格式（不再有独立自检节，避免重复）", () => {
  const text = prompt();
  assert.doesNotMatch(text, /交卷前自检/);
  assert.match(text, /每一项、每一行每一格都要有内容/);
});

test("提示词随预算参数变化（防止模板失效）", () => {
  const text = buildBenchPrompt({
    workspace: "/w",
    tools: [],
    maxTurns: 7,
    model: "m",
    searchBudget: 9,
    searchesUsed: 3,
  });
  assert.match(text, /最多 7 轮/);
  assert.match(text, /不超过 9 次（已用 3 次）/);
});

test("中文单位统一简体，且不要求全局繁简转换", () => {
  const text = prompt();
  assert.match(text, /中文单位统一简体/, "要有繁简规范");
  assert.match(text, /万美元、亿元/, "给出具体例子");
  assert.match(text, /数字保留原文精度/, "不得四舍五入");
  assert.match(text, /不做全局繁简转换/, "避免误伤专有名词");
});

test("搜索后端说明：由环境决定，别传 deepseek", () => {
  const text = prompt();
  assert.match(text, /搜索后端由环境配置决定/);
  assert.match(text, /不要传 `backend=deepseek`/);
  assert.match(text, /必定失败/);
});

test("答案格式：『谁的X』题必须同时写出主体与属性", () => {
  const text = prompt();
  assert.match(text, /谁的 X \/ 哪家的 X \/ 哪个机构的 X/, "规则要覆盖这三类问法");
  assert.match(text, /主体和 X 都要写出来/, "要说明两者缺一不可");
});

test("新增三类通用行为规则：最高赞内容 / 统计计数 / 论文作者", () => {
  const text = prompt();
  assert.match(text, /获赞最高/);
  assert.match(text, /不要用账号简介/);
  assert.match(text, /逐页枚举/);
  assert.match(text, /第一作者/);
  assert.match(text, /通讯作者/);
  assert.match(text, /完整作者列表/);
});

test("表格 / 名单 / 多行数据：推理中逐行比对、名单按权威页列全", () => {
  const text = prompt();
  assert.match(text, /表格 \/ 名单 \/ 多行数据/);
  assert.match(text, /推理中\*\*逐行列出/);
  assert.match(text, /权威源名单页/);
  assert.match(text, /逐项列全/);
  assert.match(text, /没有漏行/);
});

test("图表题要求逐点读数、不许目测趋势", () => {
  const text = prompt();
  assert.match(text, /图表 \/ 曲线类任务/);
  assert.match(text, /逐点读数值/);
  assert.match(text, /不要凭整体趋势/);
});

test("人名回译要求中文原始来源，禁止从拼音猜字", () => {
  const text = prompt();
  assert.match(text, /人名回译/);
  assert.match(text, /不要自己从拼音回译/);
  assert.match(text, /中文写法未确认/);
});

test("交付格式：只给答案，不写解释；出处只在题目要求时附", () => {
  const text = prompt();
  assert.match(text, /只给答案，不写解释/);
  assert.match(text, /任务明确要求出处时，才在最后附来源链接/);
  assert.match(text, /不要写「依据」「推理过程」/);
});

test("交付格式：答案要覆盖题目问到的每个关键词/方面（防漏限定）", () => {
  const text = prompt();
  assert.match(text, /答案要把题目问到的每个关键词、每个方面都写全/);
  assert.match(text, /宁可多写一个关键词，也不要漏/);
});
test("交付格式：第一行就是答案本身 + 完整性要求", () => {
  const text = prompt();
  assert.match(text, /第一行就是答案本身/);
  assert.match(text, /每一项、每一行每一格都要有内容/);
  assert.match(text, /不要因为某一项不确定就把整份结论写成「无法确认」/);
});

test("提示词：换路总纲、工具用法、工作流程编号 1–27 不重复（另含爬取任务小节）", () => {
  const text = prompt();
  assert.match(text, /查不到时怎么换路/);
  assert.match(text, /工具怎么选/);
  assert.match(text, /多条线索的题/);
  assert.match(text, /枚举筛选题/);
  assert.match(text, /图片题的硬流程/);
  assert.match(text, /新闻截图题/);
  assert.match(text, /文字给参照点、画面给另一部分时/);
  assert.match(text, /从图片生成搜索词/);
  assert.match(text, /宁多勿漏/);
  const flowEnd = Math.min(
    ...["## 批量爬取任务", "## 人物属性类任务"].map((m) => text.indexOf(m)).filter((i) => i >= 0),
  );
  const section = text.slice(text.indexOf("## 工作流程"), flowEnd);
  const numbers = [...section.matchAll(/^(\d+)\. /gm)].map((m) => Number(m[1]));
  assert.deepEqual(numbers, Array.from({ length: 27 }, (_, i) => i + 1), "编号应从 1 到 21 连续不重复");
});

test("不确定时也要给最可能结论（不再只说未能确认）", () => {
  const text = prompt();
  assert.match(text, /直接给出最可能的结论/);
  assert.match(text, /不要只回「未能确认」/);
  assert.match(text, /不要在答案里解释推断过程/);
});

test("提示词有爬取任务小节：crawl_site/crawl_status 流程", () => {
  const text = prompt();
  assert.match(text, /## 批量爬取任务/);
  assert.match(text, /crawl_site/);
  assert.match(text, /crawl_status/);
  assert.match(text, /refresh: true/);
  assert.match(text, /fields/);
  assert.match(text, /自动化调研与爬取 agent/);
});
