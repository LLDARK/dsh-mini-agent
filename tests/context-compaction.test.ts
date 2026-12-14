/**
 * 上下文压缩的「连续性」回归测试。
 *
 * 缺陷：历史超预算时只做机械丢弃，压缩后模型只剩「当前提问 + 最近几步」，
 * 任务目标、已确认结论、做过什么全断，需要用户重新喂背景。
 *
 * 修复：压缩发生时注入一段有界的「任务骨架」（目标 / 已确认 / 已做过 / 卡点），
 * 作为一条 user 消息放在 system 之后。未压缩时不注入，行为与改动前完全一致。
 */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { prepareContext } from "../src/core/session/preparation";
import { Session } from "../src/core/session";

const SKELETON_MARK = '任务骨架';
const GOAL_MARK = '本次任务的原始目标';

function tempSession(): Session {
  const dir = mkdtempSync(join(tmpdir(), "harness-compact-"));
  return Session.open({ dir: join(dir, ".harness", "sessions"), workspace: dir });
}

/** 造一段「工具调用 + 助手结论」的长会话，用于触发压缩。 */
function seedLongSession(session: Session, options: { goal: string; rounds: number }): void {
  session.append({
    type: "session.start",
    goal: options.goal,
    model: "test",
    workspace: "/w",
  });
  for (let i = 1; i <= options.rounds; i += 1) {
    session.append({ type: "user.message", text: `第 ${i} 轮：继续查` });
    session.append({
      type: "assistant.message",
      text: "",
      toolCalls: [{ id: `c${i}`, name: "web_search", arguments: `{"q":${i}}` }],
    });
    session.append({
      type: "tool.result",
      callId: `c${i}`,
      name: "web_search",
      ok: true,
      content: "搜索结果".repeat(200),
    });
    session.append({ type: "assistant.message", text: `第 ${i} 轮结论：查到第 ${i} 条线索`, toolCalls: [] });
    session.append({ type: "turn.end", reason: "completed", turns: i });
  }
}

function skeletonOf(messages: ReadonlyArray<{ role: string; content: string }>): string | undefined {
  return messages.find((message) => message.content.includes(SKELETON_MARK))?.content;
}

/** 独立注入的「原始目标」消息（与骨架区分：骨架首行是"任务骨架"，注入首行是"原始目标"）。 */
function goalInjections(messages: ReadonlyArray<{ role: string; content: string }>): string[] {
  return messages.filter((message) => message.content.includes(GOAL_MARK)).map((m) => m.content);
}

test("未触发压缩时不注入骨架，但原始目标会以独立消息补进上下文", () => {
  const session = tempSession();
  session.append({ type: "session.start", goal: "目标：算一下 1+1", model: "test", workspace: "/w" });
  session.append({ type: "user.message", text: "1+1 等于几" });
  session.append({ type: "assistant.message", text: "等于 2", toolCalls: [] });

  const prepared = prepareContext(session.all, {
    systemPrompt: "sys",
    maxInputTokens: 200_000,
    keepRecentMessages: 30,
    foldToolResultChars: 3_000,
  });

  assert.equal(prepared.droppedMessages, 0, "这个用例不该触发丢弃");
  assert.equal(skeletonOf(prepared.messages), undefined, "未压缩时不能凭空多一条摘要");
  // 未压缩时补的是「原始目标」独立消息（这正是本次修复的缺口）
  assert.deepEqual(
    prepared.messages.map((m) => m.role),
    ["system", "user", "user", "assistant"],
    "未压缩时应多一条 goal 注入，其余顺序不变",
  );
  const goals = goalInjections(prepared.messages);
  assert.equal(goals.length, 1, "原始目标只能出现一次");
  assert.match(goals[0]!, /算一下 1\+1/);
  assert.equal(prepared.messages[1]?.content, goals[0], "注入应紧跟在 system 之后");
});

test("压缩后骨架同时保留目标、已确认结论与工具足迹", () => {
  const session = tempSession();
  seedLongSession(session, { goal: "调研 DeepSeek V4 的发布时间与版本号", rounds: 20 });

  const prepared = prepareContext(session.all, {
    systemPrompt: "sys",
    maxInputTokens: 1_500,
    keepRecentMessages: 2,
    foldToolResultChars: 100,
    anchorText: "第 6 轮：继续查",
  });

  assert.ok(prepared.droppedMessages > 0, "这个用例应该真的触发压缩");
  const skeleton = skeletonOf(prepared.messages);
  assert.ok(skeleton, "压缩后必须注入任务骨架");
  assert.match(skeleton, /【目标】/, "骨架要保留任务目标");
  assert.match(skeleton, /DeepSeek V4 的发布时间与版本号/, "目标内容不能丢");
  assert.match(skeleton, /【已确认】/, "骨架要保留已确认结论");
  assert.match(skeleton, /第 \d+ 轮结论/, "已确认里要有助手结论");
  assert.match(skeleton, /【已做过】/, "骨架要保留工具足迹");
  assert.match(skeleton, /web_search×\d+/, "工具足迹要带调用次数");

  // 骨架必须是 system 之后的第一条，且标注为系统注入
  assert.equal(prepared.messages[0]?.role, "system");
  assert.equal(prepared.messages[1]?.content, skeleton);
  assert.match(skeleton, /不属于用户的新指令/);
});

test("【已确认】只取有正文的助手消息，跳过只发工具调用的空文本", () => {
  const session = tempSession();
  session.append({ type: "session.start", goal: "核对发票金额", model: "test", workspace: "/w" });
  session.append({ type: "user.message", text: "开始" });
  session.append({
    type: "assistant.message",
    text: "真实结论甲：金额是 42" + "（附注）".repeat(60),
    toolCalls: [],
  });
  // 中间若干轮只调工具、正文为空——这些不能占用【已确认】的位置
  for (let i = 1; i <= 40; i += 1) {
    session.append({
      type: "assistant.message",
      text: "",
      toolCalls: [{ id: `f${i}`, name: "read_file", arguments: `{"path":"f${i}"}` }],
    });
    session.append({ type: "tool.result", callId: `f${i}`, name: "read_file", ok: true, content: "x".repeat(4000) });
    session.append({ type: "user.message", text: `继续核对 ${i}` });
  }
  session.append({
    type: "assistant.message",
    text: "真实结论乙：清单共 3 项" + "（附注）".repeat(60),
    toolCalls: [],
  });
  session.append({ type: "user.message", text: "再确认一次" });
  session.append({ type: "assistant.message", text: "", toolCalls: [{ id: "c2", name: "read_file", arguments: "{}" }] });
  session.append({ type: "tool.result", callId: "c2", name: "read_file", ok: true, content: "y".repeat(4000) });

  const prepared = prepareContext(session.all, {
    systemPrompt: "sys",
    maxInputTokens: 3_000,
    keepRecentMessages: 2,
    foldToolResultChars: 100,
    anchorText: "再确认一次",
  });

  assert.ok(prepared.droppedMessages > 0, "这个用例应该真的触发压缩");
  const skeleton = skeletonOf(prepared.messages);
  assert.ok(skeleton, "应该触发压缩并注入骨架");
  assert.match(skeleton, /真实结论甲/, "较早但有效的结论也要保留");
  assert.match(skeleton, /真实结论乙/, "最近的有效结论要保留");
  // 空文本不能变成空条目
  assert.doesNotMatch(skeleton, /【已确认】\n- \n/, "空文本助手消息不能占一条");
});

test("骨架长度不超过上限（默认 1200，配置可收紧）", () => {
  const longGoal = "这是一个非常长的任务目标".repeat(80);

  const withDefault = (() => {
    const session = tempSession();
    seedLongSession(session, { goal: longGoal, rounds: 100 });
    return prepareContext(session.all, {
      systemPrompt: "sys",
      maxInputTokens: 8_000,
      keepRecentMessages: 2,
      foldToolResultChars: 100,
    });
  })();
  const defaultSkeleton = skeletonOf(withDefault.messages);
  assert.ok(defaultSkeleton, "应该注入骨架");
  assert.ok(defaultSkeleton!.length <= 1_200, `骨架超上限：${defaultSkeleton!.length}`);

  const withTightCap = (() => {
    const session = tempSession();
    seedLongSession(session, { goal: longGoal, rounds: 100 });
    return prepareContext(session.all, {
      systemPrompt: "sys",
      maxInputTokens: 8_000,
      keepRecentMessages: 2,
      foldToolResultChars: 100,
      skeletonChars: 400,
    });
  })();
  const tightSkeleton = skeletonOf(withTightCap.messages);
  assert.ok(tightSkeleton, "收紧上限后仍应注入骨架");
  assert.ok(tightSkeleton!.length <= 400, `收紧后骨架超上限：${tightSkeleton!.length}`);
});

test("预算过小时不注入骨架，避免把真实内容挤掉", () => {
  const session = tempSession();
  seedLongSession(session, { goal: "小预算场景", rounds: 3 });

  const prepared = prepareContext(session.all, {
    systemPrompt: "sys",
    maxInputTokens: 120,
    keepRecentMessages: 2,
    foldToolResultChars: 100,
  });

  assert.equal(skeletonOf(prepared.messages), undefined, "预算低于阈值时不应注入骨架");
});

test("极端输入下收敛有上限：不会死循环，也不会无限丢组", () => {
  const session = tempSession();
  session.append({ type: "session.start", goal: "极端输入", model: "test", workspace: "/w" });
  // 2000 轮、每轮一大块工具结果：远超任何预算，逼着压缩把所有组丢光
  for (let i = 1; i <= 2_000; i += 1) {
    session.append({ type: "user.message", text: `第 ${i} 轮` });
    session.append({
      type: "assistant.message",
      text: "",
      toolCalls: [{ id: `x${i}`, name: "web_search", arguments: `{"i":${i}}` }],
    });
    session.append({ type: "tool.result", callId: `x${i}`, name: "web_search", ok: true, content: "结果".repeat(500) });
  }

  const started = Date.now();
  const prepared = prepareContext(session.all, {
    systemPrompt: "sys",
    maxInputTokens: 1_000,
    keepRecentMessages: 2,
    foldToolResultChars: 50,
  });
  const elapsed = Date.now() - started;

  assert.ok(prepared.droppedMessages > 0, "应当触发压缩");
  assert.ok(elapsed < 5_000, `压缩耗时异常（疑似未收敛）：${elapsed}ms`);
  // 收敛后仍必须是合法上下文：system 在最前，且不会残留孤儿 tool 消息打头
  assert.equal(prepared.messages[0]?.role, "system");
  assert.notEqual(prepared.messages[1]?.role, "tool");
});

test("骨架本身也计入预算：注入后不会把上下文撑爆太多", () => {
  const session = tempSession();
  seedLongSession(session, { goal: "预算边界", rounds: 20 });

  const maxInputTokens = 2_000;
  const prepared = prepareContext(session.all, {
    systemPrompt: "sys",
    maxInputTokens,
    keepRecentMessages: 2,
    foldToolResultChars: 100,
  });

  assert.ok(skeletonOf(prepared.messages), "应该注入骨架");
  // 骨架最多占预算 20%，允许少量溢出（组丢光时接受边界）
  assert.ok(
    prepared.estimatedTokens <= maxInputTokens * 1.25,
    `注入骨架后超出预算过多：${prepared.estimatedTokens} / ${maxInputTokens}`,
  );
});
// ───────────────────────────────────────────────────────────────────────────
// session.start.goal 进入上下文：注入与去重
// ───────────────────────────────────────────────────────────────────────────

test("压缩后目标已被丢弃时：由骨架【目标】负责，不再独立注入", () => {
  const session = tempSession();
  seedLongSession(session, { goal: "调研 DeepSeek V4 的发布时间与版本号", rounds: 20 });

  const prepared = prepareContext(session.all, {
    systemPrompt: "sys",
    maxInputTokens: 1_500,
    keepRecentMessages: 2,
    foldToolResultChars: 100,
  });

  const skeleton = skeletonOf(prepared.messages);
  assert.ok(skeleton, "压缩后应有骨架");
  assert.match(skeleton!, /【目标】.*DeepSeek V4/, "骨架负责保留目标");
  assert.equal(goalInjections(prepared.messages).length, 0, "有骨架时不能再独立注入，避免重复");
});

test("压缩后目标仍在上下文（bench 单题形态）：骨架不再写【目标】，全文恰好一次", () => {
  const question = "这道题问的是 DeepSeek V4 的发布时间";
  const session = tempSession();
  session.append({ type: "session.start", goal: question, model: "test", workspace: "/w" });
  session.append({ type: "user.message", text: question });
  for (let i = 1; i <= 40; i += 1) {
    session.append({ type: "assistant.message", text: "", toolCalls: [{ id: `b${i}`, name: "web_search", arguments: "{}" }] });
    session.append({ type: "tool.result", callId: `b${i}`, name: "web_search", ok: true, content: "结果".repeat(300) });
  }

  const prepared = prepareContext(session.all, {
    systemPrompt: "sys",
    maxInputTokens: 2_000,
    keepRecentMessages: 2,
    foldToolResultChars: 100,
    anchorText: question, // bench 里 AgentLoop 会传本次提问
  });

  assert.ok(prepared.droppedMessages > 0, "应当触发压缩");
  const skeleton = skeletonOf(prepared.messages);
  assert.ok(skeleton, "压缩后应有骨架");
  assert.doesNotMatch(skeleton!, /【目标】/, "目标已在上文时骨架不能再写一遍");
  assert.equal(goalInjections(prepared.messages).length, 0, "也不能再独立注入");

  const occurrences = prepared.messages
    .map((m) => m.content)
    .join("\\n")
    .split(question).length - 1;
  assert.equal(occurrences, 1, `目标在上下文里只能出现一次，实际 ${occurrences} 次`);
});

test("没有 session.start（goal 缺失）时：不注入任何东西，序列与改动前一致", () => {
  const session = tempSession();
  session.append({ type: "user.message", text: "随便聊聊" });
  session.append({ type: "assistant.message", text: "好的", toolCalls: [] });

  const prepared = prepareContext(session.all, {
    systemPrompt: "sys",
    maxInputTokens: 200_000,
    keepRecentMessages: 30,
    foldToolResultChars: 3_000,
  });

  assert.equal(goalInjections(prepared.messages).length, 0);
  assert.deepEqual(
    prepared.messages.map((m) => m.role),
    ["system", "user", "assistant"],
    "goal 缺失时不能产生任何额外消息",
  );
});

test("goal 与用户消息仅空白/换行不同：不重复注入", () => {
  const session = tempSession();
  session.append({
    type: "session.start",
    goal: "  算一下   1+1\n 等于几  ",
    model: "test",
    workspace: "/w",
  });
  session.append({ type: "user.message", text: "算一下 1+1 等于几" });
  session.append({ type: "assistant.message", text: "等于 2", toolCalls: [] });

  const prepared = prepareContext(session.all, {
    systemPrompt: "sys",
    maxInputTokens: 200_000,
    keepRecentMessages: 30,
    foldToolResultChars: 3_000,
  });

  assert.equal(goalInjections(prepared.messages).length, 0, "仅空白差异时不能重复注入");
  assert.deepEqual(prepared.messages.map((m) => m.role), ["system", "user", "assistant"]);
});

test("锚点超长、预算紧张时：goal 注入不会额外撑爆上下文", () => {
  const longQuestion = "超长提问".repeat(750); // 3000 字，本身已超预算
  const session = tempSession();
  session.append({ type: "session.start", goal: "原始目标：查某个资料", model: "test", workspace: "/w" });
  session.append({ type: "user.message", text: longQuestion });
  session.append({ type: "assistant.message", text: "收到", toolCalls: [] });

  const budget = 1_000;
  const prepared = prepareContext(session.all, {
    systemPrompt: "sys",
    maxInputTokens: budget,
    keepRecentMessages: 30,
    foldToolResultChars: 3_000,
    anchorText: longQuestion,
  });

  assert.equal(goalInjections(prepared.messages).length, 0, "装不下时宁可不注入");
  // 既有行为：锚点永不丢弃，因此总量仍可能超预算；注入不能让它更糟
  const withoutInjection = prepared.messages.every((m) => !m.content.includes(GOAL_MARK));
  assert.ok(withoutInjection);
});

// ───────────────────────────────────────────────────────────────────────────
// 骨架【已做过】：读过的文件路径清单
// ───────────────────────────────────────────────────────────────────────────

/** 追加一次「工具调用 + 结果」；content 用长文本以便稳定触发压缩。 */
function appendCall(
  session: Session,
  id: string,
  name: string,
  args: Record<string, unknown>,
  ok: boolean,
  content = "正文".repeat(800),
): void {
  session.append({
    type: "assistant.message",
    text: "",
    toolCalls: [{ id, name, arguments: JSON.stringify(args) }],
  });
  session.append({ type: "tool.result", callId: id, name, ok, content });
}

test("压缩后骨架列出读过的文件路径", () => {
  const session = tempSession();
  session.append({ type: "session.start", goal: "依次读文件并总结", model: "test", workspace: "/w" });
  session.append({ type: "user.message", text: "开始" });
  appendCall(session, "r1", "read_file", { path: "src/core/session/index.ts" }, true);
  appendCall(session, "r2", "read_file", { path: "src/core/session/types.ts" }, true);

  const prepared = prepareContext(session.all, {
    systemPrompt: "sys",
    maxInputTokens: 1_200,
    keepRecentMessages: 2,
    foldToolResultChars: 100,
  });

  const skeleton = skeletonOf(prepared.messages);
  assert.ok(skeleton, "应当触发压缩并注入骨架");
  assert.match(skeleton!, /读过：/, "【已做过】要带读过清单");
  assert.match(skeleton!, /src\/core\/session\/index\.ts/, "要列出具体路径");
  assert.match(skeleton!, /read_file×2/, "计数行仍然保留");
});

test("同一文件读过多次，路径只列一次", () => {
  const session = tempSession();
  session.append({ type: "session.start", goal: "反复读同一个文件", model: "test", workspace: "/w" });
  session.append({ type: "user.message", text: "开始" });
  appendCall(session, "r1", "read_file", { path: "src/a.ts" }, true);
  appendCall(session, "r2", "read_file", { path: "src/a.ts" }, true);
  appendCall(session, "r3", "read_file", { path: "src/a.ts" }, true);

  const prepared = prepareContext(session.all, {
    systemPrompt: "sys",
    maxInputTokens: 1_200,
    keepRecentMessages: 2,
    foldToolResultChars: 100,
  });

  const skeleton = skeletonOf(prepared.messages)!;
  const occurrences = skeleton.split("src/a.ts").length - 1;
  assert.equal(occurrences, 1, `同一路径只能列一次，实际 ${occurrences} 次`);
});

test("文件很多时路径清单被截断，骨架总长不超上限", () => {
  const session = tempSession();
  session.append({ type: "session.start", goal: "读 50 个文件", model: "test", workspace: "/w" });
  session.append({ type: "user.message", text: "开始" });
  for (let i = 1; i <= 50; i += 1) {
    appendCall(session, `f${i}`, "read_file", { path: `src/file${String(i).padStart(2, "0")}.ts` }, true);
  }

  const prepared = prepareContext(session.all, {
    systemPrompt: "sys",
    maxInputTokens: 2_000,
    keepRecentMessages: 2,
    foldToolResultChars: 100,
  });

  const skeleton = skeletonOf(prepared.messages)!;
  assert.ok(skeleton.length <= 1_200, `骨架超上限：${skeleton.length}`);
  assert.match(skeleton, /仅列前 \d+ 个/, "超出时要有省略说明");
  assert.match(skeleton, /共 50 个/, "要告诉模型总数");
  const listed = skeleton.match(/读过：([^\n]*)/)?.[1] ?? "";
  const itemCount = listed.split("、").length;
  assert.ok(itemCount <= 6, `最多列 6 条，实际 ${itemCount}`);
});

test("路径清单不会挤掉【目标】【已确认】【卡点】", () => {
  const session = tempSession();
  session.append({ type: "session.start", goal: "调研任务目标", model: "test", workspace: "/w" });
  session.append({ type: "user.message", text: "开始" });
  session.append({ type: "assistant.message", text: "已完成第一轮核对", toolCalls: [] });
  for (let i = 1; i <= 12; i += 1) {
    appendCall(session, `p${i}`, "read_file", { path: `src/mod${i}.ts` }, i !== 12);
  }

  const prepared = prepareContext(session.all, {
    systemPrompt: "sys",
    maxInputTokens: 2_000,
    keepRecentMessages: 2,
    foldToolResultChars: 100,
  });

  const skeleton = skeletonOf(prepared.messages)!;
  assert.match(skeleton, /【目标】调研任务目标/);
  assert.match(skeleton, /【已确认】/);
  assert.match(skeleton, /【已做过】/);
  assert.match(skeleton, /【卡点】/, "路径清单不能把【卡点】挤掉");
  assert.ok(skeleton.length <= 1_200, `骨架超上限：${skeleton.length}`);
});

test("没有触发压缩时不产生骨架，也就没有路径清单", () => {
  const session = tempSession();
  session.append({ type: "session.start", goal: "短会话", model: "test", workspace: "/w" });
  session.append({ type: "user.message", text: "读一下" });
  appendCall(session, "r1", "read_file", { path: "src/a.ts" }, true, "很短的内容");

  const prepared = prepareContext(session.all, {
    systemPrompt: "sys",
    maxInputTokens: 200_000,
    keepRecentMessages: 30,
    foldToolResultChars: 3_000,
  });

  assert.equal(prepared.droppedMessages, 0);
  assert.equal(skeletonOf(prepared.messages), undefined, "未压缩时不能凭空出现骨架");
});

test("write_file 的产物路径不进「读过」，计数行仍然保留", () => {
  const session = tempSession();
  session.append({ type: "session.start", goal: "读写混合", model: "test", workspace: "/w" });
  session.append({ type: "user.message", text: "开始" });
  appendCall(session, "w1", "write_file", { path: "out/report.md", content: "x" }, true);
  appendCall(session, "r1", "read_file", { path: "src/a.ts" }, true);

  const prepared = prepareContext(session.all, {
    systemPrompt: "sys",
    maxInputTokens: 1_200,
    keepRecentMessages: 2,
    foldToolResultChars: 100,
  });

  const skeleton = skeletonOf(prepared.messages)!;
  const readLine = skeleton.match(/读过：([^\n]*)/)?.[1] ?? "";
  assert.match(readLine, /src\/a\.ts/);
  assert.doesNotMatch(readLine, /out\/report\.md/, "写过的文件不能出现在「读过」里");
  assert.match(skeleton, /write_file×1/, "计数行仍要统计 write_file");
});

test("只有失败的读取不列；失败后又成功过的路径要列一次", () => {
  const session = tempSession();
  session.append({ type: "session.start", goal: "失败与重试", model: "test", workspace: "/w" });
  session.append({ type: "user.message", text: "开始" });
  appendCall(session, "f1", "read_file", { path: "src/never.ts" }, false, "读取失败：ENOENT");
  appendCall(session, "f2", "read_file", { path: "src/ok.ts" }, true);
  appendCall(session, "f3", "read_file", { path: "src/retry.ts" }, false, "读取失败：超时");
  appendCall(session, "f4", "read_file", { path: "src/retry.ts" }, true);

  const prepared = prepareContext(session.all, {
    systemPrompt: "sys",
    maxInputTokens: 1_500,
    keepRecentMessages: 2,
    foldToolResultChars: 100,
  });

  const skeleton = skeletonOf(prepared.messages)!;
  const readLine = skeleton.match(/读过：([^\n]*)/)?.[1] ?? "";
  assert.match(readLine, /src\/ok\.ts/);
  assert.match(readLine, /src\/retry\.ts/, "失败后成功过的路径要列");
  assert.doesNotMatch(readLine, /src\/never\.ts/, "只有失败的路径不能列");
  assert.equal(readLine.split("src/retry.ts").length - 1, 1, "重试路径只列一次");
});
