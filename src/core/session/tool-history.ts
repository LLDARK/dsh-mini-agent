/**
 * core/session/tool-history.ts —— 工具调用历史。
 *
 * 两个用途：
 *   1) 统计（每个工具调了几次、成功几次、返回多少字节），跑完能直接看调用画像；
 *   2) 死循环保护：同名同参数连续调用两轮以上，说明模型在原地打转，需要干预。
 */
import type { ToolCall } from "../types";
import type { AgentEvent } from "./types";

export interface ToolHistoryEntry {
  name: string;
  calls: number;
  ok: number;
  failed: number;
  bytes: number;
}

export function summarizeToolHistory(events: readonly AgentEvent[]): ToolHistoryEntry[] {
  const map = new Map<string, ToolHistoryEntry>();
  for (const event of events) {
    if (event.type !== "tool.result") continue;
    const entry = map.get(event.name) ?? { name: event.name, calls: 0, ok: 0, failed: 0, bytes: 0 };
    entry.calls += 1;
    entry.bytes += Buffer.byteLength(event.content, "utf8");
    if (event.ok) entry.ok += 1;
    else entry.failed += 1;
    map.set(event.name, entry);
  }
  return [...map.values()].sort((a, b) => b.calls - a.calls);
}

/** 把一次调用压成签名，用于判断「是不是又在做同一件事」。 */
export function signatureOf(call: ToolCall): string {
  let normalized = call.arguments.trim();
  try {
    normalized = JSON.stringify(sortKeys(JSON.parse(call.arguments)));
  } catch {
    // 参数不是合法 JSON 时退回原串
  }
  return `${call.name}::${normalized}`;
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => [k, sortKeys(v)]),
    );
  }
  return value;
}

export class LoopGuard {
  /** signature -> 累计次数 + 最近一次的 call id（后者用于「结果被压缩丢弃」时精确遗忘） */
  private readonly seen = new Map<string, { count: number; callId: string }>();

  constructor(private readonly threshold = 2) {}

  /** 记录一次调用，返回它是否已构成重复循环。 */
  observe(call: ToolCall): boolean {
    const signature = signatureOf(call);
    const count = (this.seen.get(signature)?.count ?? 0) + 1;
    this.seen.set(signature, { count, callId: call.id });
    return count >= this.threshold;
  }

  /** 该签名当前累计的调用次数（含本次），拦截时用来告诉模型"第几次"。 */
  countOf(call: ToolCall): number {
    return this.seen.get(signatureOf(call))?.count ?? 0;
  }

  /**
   * 遗忘「结果已不在上下文里」的签名。
   *
   * 语义是**删除整条计数（归零）**，不是"减 1"：被压缩丢掉的结果相当于没发生过，
   * 之后同签名可以再调用 `threshold - 1` 次，第 `threshold` 次才重新熔断。
   * 这样「压缩 → 重读」不会再被误判成原地打转，而真正的重复调用仍会在阈值处被拦。
   *
   * 边界：`presentCallIds` 为空集时会把所有签名清空（极小预算下所有工具结果都被丢，
   * 任何重读都是合理的）。这是刻意接受的行为——那种场景下熔断本就无意义，
   * 由 maxTurns 兜底；若强行不清，反而会重现"压缩后重读被拦"的死锁。
   *
   * @returns 被清除的签名数量
   */
  forgetDropped(presentCallIds: ReadonlySet<string>): number {
    let removed = 0;
    for (const [signature, entry] of this.seen) {
      if (presentCallIds.has(entry.callId)) continue;
      this.seen.delete(signature);
      removed += 1;
    }
    return removed;
  }

  reset(): void {
    this.seen.clear();
  }
}
