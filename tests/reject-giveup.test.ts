/**
 * rejectGiveUp 回归测试。
 *
 * 背景：跑分模式下模型写「没找到 / 无法确定」等于主动弃题，直接 0 分。
 * 机制是打回一次，要求给出「已确认候选 + 最可能值 + 证据强度」，且最多打回一次。
 */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { AgentLoop, isGiveUpAnswer } from "../src/core/agent-loop";
import { ScriptedProvider, say } from "../src/core/llm/scripted";
import { Session } from "../src/core/session";
import { ToolRegistry } from "../src/core/tools/registry";
import type { Tool } from "../src/core/types";

const NUDGE_MARK = "这个答复等于放弃";

function makeLoop(
  workspace: string,
  steps: ConstructorParameters<typeof ScriptedProvider>[0],
  options: { rejectGiveUp?: boolean } = {},
): { loop: AgentLoop; session: Session } {
  const session = Session.open({ dir: join(workspace, ".harness", "sessions"), workspace });
  const tool: Tool = {
    schema: {
      name: "noop",
      description: "测试用",
      parameters: { type: "object", properties: {}, additionalProperties: false },
    },
    run: async () => ({ ok: true, content: "ok" }),
  };
  const loop = new AgentLoop({
    provider: new ScriptedProvider(steps),
    registry: new ToolRegistry().register(tool),
    session,
    workspace,
    maxTurns: 4,
    ...(options.rejectGiveUp === undefined ? {} : { rejectGiveUp: options.rejectGiveUp }),
  });
  return { loop, session };
}

function nudges(session: Session): string[] {
  return session
    .filter("user.message")
    .map((event) => event.text)
    .filter((text) => text.includes(NUDGE_MARK));
}

test("模型说「没找到」会被打回一次，改为给出候选与最可能值", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "reject-giveup-"));
  const { loop, session } = makeLoop(
    workspace,
    [
      say("没找到，无法确定"),
      say("候选：赵泠 / MarryMea；最可能：21477（据其主页统计）"),
    ],
    { rejectGiveUp: true },
  );

  const result = await loop.run("赵泠回答了多少个问题");

  const sent = nudges(session);
  assert.equal(sent.length, 1, "应当打回一次");
  assert.match(sent[0]!, /只给最可能的答案本身/, "打回话术要要求只给答案");
  assert.match(sent[0]!, /不要写依据/, "打回话术不要要求写依据");
  assert.match(sent[0]!, /禁止编造数字/, "打回话术要禁止编造");
  assert.equal(result.reason, "completed");
  assert.match(result.text, /21477/, "第二次答复应当被采纳");
});

test("连续放弃也只打回一次，不会形成循环", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "reject-giveup-once-"));
  const { loop, session } = makeLoop(
    workspace,
    [say("没找到"), say("还是没找到")],
    { rejectGiveUp: true },
  );

  const result = await loop.run("查一个查不到的东西");

  assert.equal(nudges(session).length, 1, "最多打回一次");
  assert.equal(result.reason, "completed", "第二次答复直接采纳，不再循环");
  assert.equal(result.text, "还是没找到");
});

test("正常完成不会被打回", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "reject-giveup-normal-"));
  const { loop, session } = makeLoop(workspace, [say("答案是 42")], { rejectGiveUp: true });

  const result = await loop.run("1+1 等于几");

  assert.equal(nudges(session).length, 0);
  assert.equal(result.text, "答案是 42");
});

test("未开启 rejectGiveUp 时（交互模式）行为不变", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "reject-giveup-off-"));
  const { loop, session } = makeLoop(workspace, [say("没找到")]);

  const result = await loop.run("随便问问");

  assert.equal(nudges(session).length, 0, "交互模式不应被打回");
  assert.equal(result.text, "没找到");
});

test("兜底文案与「放弃性答复」判定不重叠，不会互相触发", () => {
  // ensureAnswer 的兜底文案若被判成放弃，就会在打回后落到兜底再被打回的死循环里
  assert.equal(isGiveUpAnswer("未能得到确定结论"), false);
  assert.equal(isGiveUpAnswer("没找到"), true);
  assert.equal(isGiveUpAnswer(""), true);

  const fallback = "未能得到确定结论";
  assert.equal(fallback.length > 0, true);
});