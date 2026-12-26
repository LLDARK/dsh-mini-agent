/**
 * 到 outOfTime 阈值时，正在进行的模型请求/工具调用要被中断，留出时间做「最终收尾」。
 * 之前只在一轮开始时检查，慢模型响应跨过阈值后可能没时间收尾 → 被 backstop 杀掉。
 */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { AgentLoop } from "../src/core/agent-loop";
import { Session } from "../src/core/session";
import { ToolRegistry } from "../src/core/tools/registry";
import type { LlmProvider } from "../src/core/types";

test("慢模型请求跨过 outOfTime 阈值会被中断，然后用剩余预算收尾", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "deadline-guard-"));
  const session = Session.open({ dir: join(workspace, ".harness", "sessions"), workspace });
  let calls = 0;
  const provider: LlmProvider = {
    name: "slow",
    async chat(_req, signal) {
      calls += 1;
      if (calls === 1) {
        // 模拟慢模型：一直等到被我们的 deadline guard 中断
        return await new Promise((_resolve, reject) => {
          const timer = setTimeout(() => reject(new Error("timeout-test-never-finishes")), 8000);
          signal?.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              reject(new DOMException("Aborted", "AbortError"));
            },
            { once: true },
          );
        });
      }
      return { text: "最终答案", toolCalls: [] };
    },
  };
  const loop = new AgentLoop({
    provider,
    registry: new ToolRegistry(),
    session,
    workspace,
    maxTurns: 4,
    deadlineAt: Date.now() + 500,
    finalReserveMs: 300,
  });

  const started = Date.now();
  const result = await loop.run("测试慢模型");
  assert.equal(calls, 2, "第一次被中断，第二次是收尾请求");
  assert.equal(result.reason, "completed");
  assert.equal(result.text, "最终答案");
  assert.ok(Date.now() - started < 4000, "应在 deadline 附近被中断而不是等到 8s");
});