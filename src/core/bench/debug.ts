/**
 * core/bench/debug.ts —— 跑分「黑匣子」。
 *
 * 平台只告诉我们「这题对/错」，不给过程。要优化就只能自己留证据：
 * 每道题答完后把「题目、最终答案、工具调用序列、轨迹文件」落到一个固定目录，
 * 这样事后能逐题复盘——是没搜到、搜到了没看、还是看到了答偏了。
 *
 * 只在 DSH_BENCH_DEBUG=1 时启用，默认关闭：跑分时多写一个文件不影响评分，
 * 但没必要每题都落盘。
 */
import { copyFile, mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AgentEvent } from "../session/types";

export const DEBUG_ENV = "DSH_BENCH_DEBUG";

export function debugEnabled(): boolean {
  return process.env[DEBUG_ENV] === "1";
}

export interface DebugDumpOptions {
  prompt: string;
  answer: string;
  tracePath: string;
  events: readonly AgentEvent[];
  startedAt: number;
  extra?: Record<string, unknown>;
}

/** 把一次作答的现场写到 ~/.dsh-bench-debug/<时间戳>/ 。失败只打日志，绝不影响交卷。 */
export async function dumpDebug(options: DebugDumpOptions): Promise<string | undefined> {
  try {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const dir = join(homedir(), ".dsh-bench-debug", stamp);
    await mkdir(dir, { recursive: true });

    const calls: Array<Record<string, unknown>> = [];
    const results = new Map<string, string>();
    for (const event of options.events) {
      if (event.type === "assistant.message") {
        for (const call of event.toolCalls) {
          calls.push({ id: call.id, name: call.name, arguments: call.arguments });
        }
      } else if (event.type === "tool.result") {
        results.set(event.callId, event.content.slice(0, 1200));
      }
    }
    for (const call of calls) {
      call.result = results.get(String(call.id)) ?? "";
    }

    const summary = {
      startedAt: options.startedAt,
      durationMs: Date.now() - options.startedAt,
      prompt: options.prompt,
      answer: options.answer,
      toolCalls: calls,
      trace: options.tracePath,
      ...options.extra,
    };
    await writeFile(join(dir, "summary.json"), JSON.stringify(summary, null, 2), "utf8");
    try {
      await copyFile(options.tracePath, join(dir, "trace.jsonl"));
    } catch {
      // 轨迹拷不过来不影响 summary
    }
    return dir;
  } catch {
    return undefined;
  }
}