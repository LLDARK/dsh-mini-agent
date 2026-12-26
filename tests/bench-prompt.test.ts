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
  assert.match(text, /## 人物属性题/, "应有独立小节");
  assert.match(text, /一手：本人主页、本人实名社交账号/, "一手要写明具体形态");
  assert.match(text, /二手：百度百科、百度知道、知乎回答/, "二手要写明具体形态");
  assert.match(text, /播客、YouTube/, "播客/YouTube 的归类必须写明");
  assert.match(text, /本人出镜时才算一手/, "播客/YouTube 只有确认本人出镜才算一手");
});

test("人物属性题：冲突与仅二手时的输出格式写死", () => {
  const text = prompt();
  assert.match(text, /冲突时一手优先/, "冲突处理要明确");
  assert.match(text, /仅二手来源，未见一手确认/, "只有二手时必须标注来源等级");
  assert.match(text, /不得写成确定结论/, "不能把二手写成确定结论");
});

test("人物属性题：关键词保留与反确认偏误", () => {
  const text = prompt();
  assert.match(text, /学士、本科、硕士、博士/, "答案必须保留学位关键词");
  assert.match(text, /禁止确认偏误/, "要显式禁止确认偏误");
  assert.match(text, /不得再搜/, "冲突后不得朝单一方向自证");
});

test("自检清单包含人物题来源等级检查", () => {
  const text = prompt();
  assert.match(text, /人物题：学位\/学历关键词/, "自检要覆盖人物题");
  assert.match(text, /仅二手/, "自检要提醒标注来源等级");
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
  assert.match(text, /中文单位统一用简体输出/, "要有繁简规范");
  assert.match(text, /万美元、亿元/, "给出具体例子");
  assert.match(text, /数字保留原文精度/, "不得四舍五入");
  assert.match(text, /不要做全局繁简转换/, "避免误伤专有名词");
});

test("搜索后端只用 fusion / tavily，避免必败的 deepseek 调用", () => {
  const text = prompt();
  assert.match(text, /搜索后端由环境配置决定/, "要说明后端由环境决定");
  assert.match(text, /不要传 `backend=deepseek`/, "要点名禁止的后端");
  assert.match(text, /必定失败/, "要说明原因，否则模型会再试");
});

test("答案格式：『谁的X』题必须同时写出主体与属性", () => {
  const text = prompt();
  assert.match(text, /谁的 X \/ 哪家的 X \/ 哪个机构的 X/, "规则要覆盖这三类问法");
  assert.match(text, /「谁」和 X 都是答案的一部分/, "要说明两者缺一不可");
  assert.match(text, /只写 X 不写「谁」视为不完整/, "要给出不完整的判据");
});

test("新增三类通用行为规则：最高赞内容 / 统计计数 / 论文作者", () => {
  const text = buildBenchPrompt({ workspace: ".", tools: [], maxTurns: 12, model: "m" });
  assert.match(text, /获赞最高/, "要有「获赞最高」类规则");
  assert.match(text, /不要用账号简介/, "必须禁止用账号简介代替具体内容");
  assert.match(text, /逐页枚举/, "计数题要求逐页枚举");
  assert.match(text, /第一作者/, "论文题要求按作者列表取第一作者");
  assert.match(text, /通讯作者/, "论文题要排除通讯作者");
  assert.match(text, /完整作者列表/, "论文题要求先抄录完整作者列表再取第一作者");
});

test("表格/日志类题要求逐行列候选再比对（Dove's Guide 挑错行的教训）", () => {
  const text = buildBenchPrompt({ workspace: ".", tools: [], maxTurns: 12, model: "m" });
  assert.match(text, /表格 \/ 日志 \/ 清单类多行数据/);
  assert.match(text, /逐行列出/);
  assert.match(text, /挑错一行整题就废/);
});

test("图表题要求逐点读数、不许目测趋势（fast.ai 漏点的教训）", () => {
  const text = buildBenchPrompt({ workspace: ".", tools: [], maxTurns: 12, model: "m" });
  assert.match(text, /图表 \/ 曲线类问题/);
  assert.match(text, /逐点读数值/);
  assert.match(text, /不要凭整体趋势/);
});

test("人名回译要求中文原始来源，禁止从拼音猜字（长安大学王振/王震的教训）", () => {
  const text = buildBenchPrompt({ workspace: ".", tools: [], maxTurns: 12, model: "m" });
  assert.match(text, /人名回译/);
  assert.match(text, /不要自己从拼音回译/);
  assert.match(text, /中文写法未确认/);
});

test("答案可以详细、可以附来源链接（题目要求出处时必须附）", () => {
  const text = buildBenchPrompt({ workspace: ".", tools: [], maxTurns: 12, model: "m" });
  assert.match(text, /可以详细，可以附来源/);
  assert.match(text, /题目明确要求给出处时\*\*必须\*\*附/);
  assert.match(text, /附不附都行/);
});

test("答案该长就长、该短就短（题目要什么答什么）", () => {
  const text = buildBenchPrompt({ workspace: ".", tools: [], maxTurns: 12, model: "m" });
  assert.match(text, /该长就长、该短就短/);
  assert.match(text, /题目要什么就答什么/);
  assert.match(text, /关键答案不缺/);
});

test("名单/表格题要求按权威名单页逐项列全、字段去主页核实（漏刘建亚的教训）", () => {
  const text = buildBenchPrompt({ workspace: ".", tools: [], maxTurns: 12, model: "m" });
  assert.match(text, /名单 \/ 表格类题/);
  assert.match(text, /权威源名单页/);
  assert.match(text, /逐项列全/);
  assert.match(text, /没有漏行/);
});

test("提示词：新增换路总纲与工具用法，答题流程编号不重复", () => {
  const text = prompt();
  assert.match(text, /查不到时怎么换路/);
  assert.match(text, /工具怎么选/);
  const section = text.slice(text.indexOf("## 答题流程"), text.indexOf("## 人物属性题"));
  const numbers = [...section.matchAll(/^(\d+)\. /gm)].map((m) => Number(m[1]));
  assert.deepEqual(numbers, Array.from({ length: 26 }, (_, i) => i + 1), "编号应从 1 到 26 连续不重复");
});

test("不确定时也要给最可能结论（不再只说未能确认）", () => {
  const text = prompt();
  assert.match(text, /先给出最可能的结论/);
  assert.match(text, /不要只回「未能确认」/);
  assert.match(text, /每个小问、每一行每一个应填字段都要有内容/);
});
