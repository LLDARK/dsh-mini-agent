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

const SKELETON_MARK = "系统注入";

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

test("未触发压缩时不注入骨架，上下文与改动前一致", () => {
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
  assert.deepEqual(
    prepared.messages.map((m) => m.role),
    ["system", "user", "assistant"],
    "未压缩时消息序列必须与改动前一致",
  );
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