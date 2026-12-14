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
  assert.match(text, /一手与二手冲突时以一手为准/, "冲突处理要明确");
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

test("人物属性题：强制核实查询（最多一次，二选一模板）", () => {
  const text = prompt();
  assert.match(text, /强制核实查询/, "要有强制核实查询");
  assert.match(text, /最多一次/, "最多一次");
  assert.match(text, /<姓名> <学校名> 学历\/毕业/, "给出学校名模板");
  assert.match(text, /site:<学校域名> <姓名>/, "给出 site 模板");
  assert.match(text, /不得反复重试/, "禁止反复重试");
  assert.match(text, /没有结果也停下来/, "无结果也要停手转裁决");
});

test("人物属性题：冲突裁决按具体性优先，其次按来源等级", () => {
  const text = prompt();
  assert.match(text, /带具体学校名 \/ 毕业年份 \/ 院系名/, "要写明具体性判据");
  assert.match(text, /两者都带具体信息时按来源等级/, "都要具体时按来源等级");
  assert.match(text, /本人主页\/学校官方 > 权威媒体 > 百科\/问答/, "来源等级顺序要写明");
  assert.match(text, /只有百科、且两条都没有任何具体学校\/年份信息/, "仅百科且无具体信息时才按二手处理");
});

test("人物属性题：核实查询与反确认偏误不冲突（只做一次）", () => {
  const text = prompt();
  assert.match(text, /禁止确认偏误/, "保留反确认偏误");
  assert.match(text, /核实查询也只做第 3 步那 1 次/, "核实查询限一次");
});
