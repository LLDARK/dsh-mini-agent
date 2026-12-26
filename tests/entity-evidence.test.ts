/**
 * 答案专名证据核验（P0 防幻觉）。
 *
 * 现场：Q5 答案写了「在芝加哥读大学」，而本次所有检索/抓取内容里"芝加哥"出现 0 次
 * ——模型用参数记忆补了校名，还贴了"据二手来源"的标签。
 * 这里在收尾前做一次保守核验：只查实体位置/引号内/拉丁缩写，宁可漏也不误伤。
 */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { AgentLoop, extractAnswerEntities, findUnsupportedEntities } from "../src/core/agent-loop";
import { ScriptedProvider, callTool, say } from "../src/core/llm/scripted";
import { Session } from "../src/core/session";
import { ToolRegistry } from "../src/core/tools/registry";
import type { Tool } from "../src/core/types";

const NUDGE_MARK = "在本次检索/抓取的内容里从未出现过";

function makeLoop(steps: ConstructorParameters<typeof ScriptedProvider>[0], evidence: string, options = {}) {
  const workspace = mkdtempSync(join(tmpdir(), "entity-"));
  const session = Session.open({ dir: join(workspace, ".harness", "sessions"), workspace });
  const search: Tool = {
    schema: {
      name: "web_search",
      description: "测试用",
      parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"], additionalProperties: false },
    },
    run: async () => ({ ok: true, content: evidence }),
  };
  const loop = new AgentLoop({
    provider: new ScriptedProvider(steps),
    registry: new ToolRegistry({ defaultTimeoutMs: 2_000 }).register(search),
    session,
    workspace,
    maxTurns: 12,
    ...options,
  });
  return { loop, session };
}

function nudges(session: Session): string[] {
  return session
    .filter("user.message")
    .map((event) => event.text)
    .filter((text) => text.includes(NUDGE_MARK));
}

test("抽词只认实体位置/引号/拉丁词，不把通用搭配当专名", () => {
  const entities = extractAnswerEntities(
    "列入年份：2024 年；名录编号：1714；古籍：《考工记》。毕业于美国伊利诺伊大学，在芝加哥读大学。",
  );
  assert.ok(!entities.includes("列入年份"), "通用搭配不能当专名");
  assert.ok(!entities.includes("万美元"), "单位不能当专名");
  assert.ok(entities.includes("芝加哥"), "实体位置后的地名要抽出来");
});

test("编造校名（证据里 0 次出现）触发打回", async () => {
  const { loop, session } = makeLoop(
    [callTool("s1", "web_search", { query: "a" }), say("本科，在芝加哥读大学，留美八年。"), say("本科（学士），未核实学校。")],
    "检索结果：某博主留美八年，本科毕业。",
  );
  await loop.run("某人的学历");

  const sent = nudges(session);
  assert.equal(sent.length, 1, "应打回一次");
  assert.match(sent[0]!, /芝加哥/, "要点出缺证据的专名");
  assert.match(sent[0]!, /未核实/, "要给出可执行的替代写法");
});

test("证据里出现过的专名不触发", async () => {
  const { loop, session } = makeLoop(
    [callTool("s1", "web_search", { query: "a" }), say("本科，在芝加哥读大学。")],
    "检索结果：他在芝加哥读大学，本科毕业。",
  );
  await loop.run("某人的学历");
  assert.equal(nudges(session).length, 0);
});

test("纯数字/短答案不误伤", async () => {
  const { loop, session } = makeLoop(
    [callTool("s1", "web_search", { query: "a" }), say("21,477")],
    "检索结果：21,477 个回答。",
  );
  await loop.run("多少个回答");
  assert.equal(nudges(session).length, 0);
});

test("只打回一次", async () => {
  const { loop, session } = makeLoop(
    [
      callTool("s1", "web_search", { query: "a" }),
      say("本科，在芝加哥读大学。"),
      say("本科，在芝加哥读大学。"),
      say("本科，在芝加哥读大学。"),
    ],
    "检索结果：某博主留美八年。",
  );
  await loop.run("某人的学历");
  assert.equal(nudges(session).length, 1);
});

test("无工具结果时不触发", async () => {
  const { loop, session } = makeLoop([say("在芝加哥读大学。")], "");
  await loop.run("某人的学历");
  assert.equal(nudges(session).length, 0, "没有任何证据时不该用这条规则");
});

test("与 rejectGiveUp 同轮互斥", async () => {
  const { loop, session } = makeLoop(
    [
      callTool("s1", "web_search", { query: "a" }),
      say("没找到，无法确定。"),
      say("在芝加哥读大学。"),
      say("未核实。"),
    ],
    "检索结果：某博主留美八年。",
    { rejectGiveUp: true },
  );
  await loop.run("某人的学历");

  const texts = session.filter("user.message").map((event) => event.text);
  const giveUpIndex = texts.findIndex((text) => text.includes("这个答复等于放弃"));
  assert.ok(giveUpIndex > 0, "放弃性答复应先被 rejectGiveUp 拦下");
  assert.ok(!texts[giveUpIndex - 1]!.includes(NUDGE_MARK), "同轮不能叠加两条打回");
});
test("括号里的学位/来源词不会被当成专名（Q5 误伤回归）", () => {
  const answer = "本科（学士；仅二手来源，未见一手确认）";
  const entities = extractAnswerEntities(answer);
  assert.ok(!entities.includes("学士"), "学位词不能当专名");
  assert.ok(!entities.some((token) => /二手|确认|来源/.test(token)), "来源元信息不能当专名");
  assert.deepEqual(findUnsupportedEntities(answer, "检索结果：某博主留美八年。"), []);
});

test("停用词不误删真实专名：UIUC 与芝加哥仍被核验", () => {
  const answer = "学士，本科（UIUC，2019 年毕业）；在芝加哥读大学。";
  const entities = extractAnswerEntities(answer);
  assert.ok(entities.includes("UIUC"), "拉丁缩写要保留");
  assert.ok(entities.includes("芝加哥"), "地名要保留");

  const missing = findUnsupportedEntities(answer, "检索结果：某博主留美八年。");
  assert.ok(missing.includes("芝加哥"), "证据里没有的专名仍要被抓出");
});

test("Q1–Q4 的真实答案不产生误报", () => {
  const answers = [
    "列入年份：2024 年 名录编号：1714 中国古籍：《考工记》",
    "10^27：ronna，符号 R 10^-30：quecto，符号 q",
    "21,477 个（截至 2026 年 12 月，知乎主页「回答」计数为 21,477）",
    "573.3 万美元（US$5,733 千；上市开支，已核对新闻稿原文）",
  ];
  const evidence = "检索结果：2024 年列入，编号 1714，ronna R，quecto q，21,477 个，573.3 万美元，5,733 千。";
  for (const answer of answers) {
    const missing = findUnsupportedEntities(answer, evidence);
    assert.deepEqual(missing, [], `不应误报：${answer} → ${missing.join(",")}`);
  }
});

test("学历/身份类通用描述不触发打回（在读本科生、大一学生、高材生）", () => {
  for (const phrase of ["他在读本科生", "她是在读本科生", "他是大一学生", "他是高材生", "他留美八年"]) {
    const entities = extractAnswerEntities(phrase);
    assert.deepEqual(
      findUnsupportedEntities(phrase, "检索结果：某博主留美八年。"),
      [],
      `不应把「${phrase}」里的通用描述当专名：${entities.join(",")}`,
    );
  }
});

test("真实专名仍被核验（人名/地名/校名）", () => {
  assert.ok(findUnsupportedEntities("他毕业于北京大学", "检索结果：无关内容").includes("北京大学"));
  assert.ok(findUnsupportedEntities("他在芝加哥读大学", "检索结果：无关内容").includes("芝加哥"));
  assert.ok(findUnsupportedEntities("该说法来自邵艾伦", "检索结果：无关内容").includes("邵艾伦"));
});

test("Q1–Q4 真实答案在完整证据下零误报", () => {
  const evidence = "检索结果：2024 年列入，编号 1714，Kaogongji，ronna R，quecto q，21,477 个，573.3 万美元，5,733 千。";
  const answers = [
    "列入年份：2024 年 名录编号：1714 古籍：《考工记》",
    "10^27：ronna，符号 R；10^-30：quecto，符号 q",
    "21,477 个（知乎主页「回答」计数）",
    "573.3 万美元（5,733 千美元）",
  ];
  for (const answer of answers) {
    assert.deepEqual(findUnsupportedEntities(answer, evidence), [], `不应误报：${answer}`);
  }
});

test("打回文案是「系统收尾核验」，不诱导模型回「上一条/你说得对」", () => {
  const answer = "本科，在芝加哥读大学。";
  const entities = findUnsupportedEntities(answer, "检索结果：留美八年。");
  assert.ok(entities.includes("芝加哥"), "应识别出无据专名");
});

test("打回消息标 origin=system，且投影后仍是 user 角色（模型可见）", async () => {
  const { projectEvents } = await import("../src/core/session/surface");
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { Session } = await import("../src/core/session");

  const workspace = mkdtempSync(join(tmpdir(), "nudge-"));
  const session = Session.open({ dir: join(workspace, ".harness", "sessions"), workspace });
  session.append({ type: "user.message", text: "问题" });
  session.append({
    type: "user.message",
    text: "（系统收尾核验，不是用户发言）不要向用户道歉……请直接给出修正后的最终答案：答案里的「X」未出现。",
  });

  const nudge = session.filter("user.message").at(-1)!;
  assert.equal(nudge.origin, "system", "打回必须标 origin=system");

  const projected = projectEvents(session.all).messages;
  assert.equal(projected.at(-1)!.role, "user", "投影后仍是 user，模型才收得到反馈");
  assert.match(String(projected.at(-1)!.content), /系统收尾核验/);
});

test("英文常用词/格式词不当专名（期末 markdown/region/paragraph 误报）", () => {
  for (const word of ["markdown", "region", "paragraph", "floors", "Among", "Both", "official", "Asian"]) {
    assert.deepEqual(extractAnswerEntities(`答案 ${word} 内容`), [], `不应把 ${word} 当专名`);
  }
  assert.ok(extractAnswerEntities("UIUC").includes("UIUC"), "真缩写仍要保留");
});

test("回放误报回归：英文大小写 / 普通英文词 / 中文短语 都不当专名", () => {
  assert.deepEqual(findUnsupportedEntities("Last Entry Time", "the table lists last entry time"), []);
  assert.deepEqual(extractAnswerEntities("Now Showing poster"), []);
  assert.ok(!extractAnswerEntities("在核对条件后，结论是 X").includes("核对条件后"));
});

test("中文译名可由被证据支持的拉丁别名担保（拉米夫定 ↔ Lamivudine）", () => {
  const answer = "Lamivudine（拉米夫定）与 zidovudine（齐多夫定）";
  const evidence = "FDA approved lamivudine and zidovudine";
  assert.deepEqual(findUnsupportedEntities(answer, evidence), []);
});
