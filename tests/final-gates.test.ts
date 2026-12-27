/**
 * 终稿闸门：表格 NA 太多 / 自己写着「未核实、推测」的裸猜 → 打回一次。
 */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { AgentLoop } from "../src/core/agent-loop";
import { ScriptedProvider, say } from "../src/core/llm/scripted";
import { Session } from "../src/core/session";
import { ToolRegistry } from "../src/core/tools/registry";

function makeLoop(workspace: string, steps: ConstructorParameters<typeof ScriptedProvider>[0]): AgentLoop {
  const session = Session.open({ dir: join(workspace, ".harness", "sessions"), workspace });
  return new AgentLoop({
    provider: new ScriptedProvider(steps),
    registry: new ToolRegistry(),
    session,
    workspace,
    maxTurns: 4,
    deliverables: false,
  });
}

test("表格题：NA 占比过高会打回一次，要求补表", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "table-gate-"));
  const bad = "| 学校 | 院士 |\n|---|---|\n| A | NA |\n| NA | B |\n| C | NA |";
  const good = "| 学校 | 院士 |\n|---|---|\n| A | 张 |\n| B | 李 |\n| C | 王 |";
  const loop = makeLoop(workspace, [say(bad), say(good), say(good)]);

  const result = await loop.run("请用 markdown 表格输出，列名依次为：学校、院士。");
  assert.equal(result.reason, "completed");
  assert.match(String(result.text), /\| B \| 李 \|/, "应以补全后的表格为准");
});

test("自己写着「仅凭/推测/未核实」的答案会被打回一次", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "guess-gate-"));
  const loop = makeLoop(workspace, [say("仅凭推测：可能是 X，未核实。"), say("X")]);
  const result = await loop.run("某事实的答案是什么？");
  assert.equal(result.reason, "completed");
  assert.equal(result.text, "X");
});
test("枚举题：只给两条清单会被打回，要求先列候选全集", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "enum-gate-"));
  const loop = makeLoop(workspace, [say("- Zidovudine\n- Lamivudine"), say("- Zidovudine\n- Lamivudine\n- Abacavir"), say("- Zidovudine\n- Lamivudine\n- Abacavir")]);
  const result = await loop.run("List all NRTI drugs that are FDA approved and contain a carbonyl group.");
  assert.equal(result.reason, "completed");
  assert.match(String(result.text), /Abacavir/, "应以补全后的清单为准");
});

test("表格形状：列名没按题目要求会被打回", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "table-shape-cols-"));
  const loop = makeLoop(workspace, [
    say("| year | count |\n|---|---|\n| 2008 | 1 |"),
    say("| 年份 | 人数 |\n|---|---|\n| 2008 | 1 |"),
    say("| 年份 | 人数 |\n|---|---|\n| 2008 | 1 |"),
  ]);
  const result = await loop.run("请用 Markdown 表格输出，列名依次为：年份、人数。");
  assert.equal(result.reason, "completed");
  assert.match(String(result.text), /\| 年份 \| 人数 \|/);
});

test("表格形状：2008-2010 年只给了两年会被打回", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "table-shape-rows-"));
  const loop = makeLoop(workspace, [
    say("| 年份 | 人数 |\n|---|---|\n| 2008 | 1 |\n| 2009 | 2 |"),
    say("| 年份 | 人数 |\n|---|---|\n| 2008 | 1 |\n| 2009 | 2 |\n| 2010 | 3 |"),
    say("| 年份 | 人数 |\n|---|---|\n| 2008 | 1 |\n| 2009 | 2 |\n| 2010 | 3 |"),
  ]);
  const result = await loop.run("请整理 2008-2010 年数据，表格中的列名依次为：年份、人数。");
  assert.equal(result.reason, "completed");
  assert.match(String(result.text), /2010/);
});

test("图片题：没用 view_image / ocr 会被打回，要求读图→实体→核实", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "image-gate-"));
  const session = Session.open({ dir: join(workspace, ".harness", "sessions"), workspace });
  const loop = new AgentLoop({
    provider: new ScriptedProvider([say("红色"), say("红色")]),
    registry: new ToolRegistry(),
    session,
    workspace,
    maxTurns: 4,
    deliverables: false,
  });
  const result = await loop.run("见图 ![附件 1](https://example.com/a.png) 它是什么颜色？");
  assert.equal(result.reason, "completed");
  const nudges = session.filter("user.message").map((event) => event.text).filter((text) => text.includes("图片题"));
  assert.ok(nudges.length >= 1, "应打回并提示读图");
});

test("多线索题会被打回，要求先逐条列条件核验", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "clue-gate-"));
  const session = Session.open({ dir: join(workspace, ".harness", "sessions"), workspace });
  const loop = new AgentLoop({
    provider: new ScriptedProvider([say("Case X"), say("Case X")]),
    registry: new ToolRegistry(),
    session,
    workspace,
    maxTurns: 4,
    deliverables: false,
  });
  const result = await loop.run("Which legal case satisfies all of the conditions below?\n1. It endorsed Alpha.\n2. It concerned Beta.");
  assert.equal(result.reason, "completed");
  const nudges = session.filter("user.message").map((event) => event.text).filter((text) => text.includes("多条线索"));
  assert.ok(nudges.length >= 1, "应打回并要求逐条列条件");
});

test("闸门时间门槛已撤销：只剩约24s时仍会打回（deadline guard 兜底）", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "nudge-time-"));
  const session = Session.open({ dir: join(workspace, ".harness", "sessions"), workspace });
  const loop = new AgentLoop({
    provider: new ScriptedProvider([say("仅凭推测是 X"), say("X")]),
    registry: new ToolRegistry(),
    session,
    workspace,
    maxTurns: 4,
    deliverables: false,
    deadlineAt: Date.now() + 70_000,
    finalReserveMs: 46_000,
  });
  const result = await loop.run("某事实的答案是什么？");
  assert.equal(result.reason, "completed");
  assert.equal(result.text, "X");
  const nudges = session.filter("user.message").map((event) => event.text).filter((text) => text.includes("系统收尾核验"));
  assert.ok(nudges.length >= 1, "已撤销 30s 门槛，闸门仍应打回");
});

test("全量题：没用 enumerate_list / crawl_site 会被打回", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "listtool-gate-"));
  const session = Session.open({ dir: join(workspace, ".harness", "sessions"), workspace });
  const loop = new AgentLoop({
    provider: new ScriptedProvider([say("- A\n- B\n- C"), say("- A\n- B\n- C")]),
    registry: new ToolRegistry(),
    session,
    workspace,
    maxTurns: 4,
    deliverables: false,
  });
  const result = await loop.run("List all items that satisfy Alpha and Beta.");
  assert.equal(result.reason, "completed");
  const nudges = session.filter("user.message").map((event) => event.text).filter((text) => text.includes("enumerate_list"));
  assert.ok(nudges.length >= 1, "应提示用 enumerate_list / crawl_site");
});

test("冗长闸门：非表格题答案太长会被打回，要求只给答案", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "verbosity-gate-"));
  const long = "X。" + "这是一段很长的解释和推理过程，".repeat(20);
  const session = Session.open({ dir: join(workspace, ".harness", "sessions"), workspace });
  const loop = new AgentLoop({
    provider: new ScriptedProvider([say(long), say("X")]),
    registry: new ToolRegistry(),
    session,
    workspace,
    maxTurns: 4,
    deliverables: false,
  });
  const result = await loop.run("What is the answer to this factual question?");
  assert.equal(result.reason, "completed");
  assert.equal(result.text, "X");
  const nudges = session.filter("user.message").map((event) => event.text).filter((text) => text.includes("太长了"));
  assert.ok(nudges.length >= 1, "应要求只给答案");
});

test("fetch_page 单次超时收紧到 15s", async () => {
  const { fetchPageTool } = await import("../src/core/tools/fetch-page");
  assert.equal(fetchPageTool.timeoutMs, 15_000);
});

test("全局上限：整个 run 最多打回 1 次（第 2 次闸门不再触发）", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "nudge-cap-"));
  const session = Session.open({ dir: join(workspace, ".harness", "sessions"), workspace });
  const loop = new AgentLoop({
    provider: new ScriptedProvider([
      say("| year | count |\n|---|---|\n| 2008 | 1 |"),
      say("| 年份 | 人数 |\n|---|---|\n| 2008 | 1 |\n| 2009 | 2 |"),
      say("| 年份 | 人数 |\n|---|---|\n| 2008 | NA |\n| 2009 | 2 |\n| 2010 | NA |"),
    ]),
    registry: new ToolRegistry(),
    session,
    workspace,
    maxTurns: 6,
    deliverables: false,
  });
  const result = await loop.run("请整理 2008-2010 年数据，表格中的列名依次为：年份、人数。");
  assert.equal(result.reason, "completed");
  const nudges = session.filter("user.message").filter((event) => event.text.includes("系统收尾核验"));
  assert.equal(nudges.length, 1, "第 2 次闸门应被全局上限挡住");
  assert.match(String(result.text), /2009/, "第 2 次回答直接接受");
});

test("entityGuard:false 时不做专名打回（bench 口径）", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "entity-off-"));
  const session = Session.open({ dir: join(workspace, ".harness", "sessions"), workspace });
  const loop = new AgentLoop({
    provider: new ScriptedProvider([say("他毕业于北京大学")]),
    registry: new ToolRegistry(),
    session,
    workspace,
    maxTurns: 4,
    deliverables: false,
    entityGuard: false,
  });
  const result = await loop.run("某人的母校是哪里？");
  assert.equal(result.reason, "completed");
  assert.equal(result.text, "他毕业于北京大学");
  const nudges = session.filter("user.message").filter((event) => event.text.includes("系统收尾核验"));
  assert.equal(nudges.length, 0);
});
