/**
 * core/bench/trace.ts —— 把会话事件流翻译成 Runner 要求的轨迹 jsonl。
 *
 * Runner 的校验很严格：UTF-8、每行一个完整 JSON、seq 从 0 连续、turn 从 1 开始
 * （首轮前的系统提示用 0）、time 是 Unix 毫秒、空行或类型错误直接判 output_error。
 * 所以这里不是「顺手 log 一下」，而是一次显式的投影：同一份事件流，投影成给模型
 * 的上下文（surface.ts）、给终端的输出（ui.ts），以及给平台的轨迹（这里）。
 */
import type { JsonObject, ToolCall } from "../types";
import type { AgentEvent } from "../session/types";

export type TraceRole = "system" | "user" | "context" | "assistant" | "tool";

export interface TraceRecord {
  seq: number;
  turn: number;
  time: number;
  role: TraceRole;
  content?: string;
  name?: string;
  arguments?: JsonObject;
  result?: string;
  source?: string;
  end_time?: number;
  /** 以下为审计扩展字段，仅在 KUN_TRACE_EXTRA=1 时输出，默认不写以保持平台契约稳定。 */
  ok?: boolean;
  call_id?: string;
  kind?: "tool" | "repair" | "nudge" | "user";
  duration_ms?: number;
}

export interface BuildTraceOptions {
  /** 系统提示词：Runner 要求首轮前的系统提示记一条 role=system、turn=0 的记录。 */
  systemPrompt: string;
  /** 本次任务开始时间（毫秒），用作 system 记录的 time。 */
  startedAt: number;
  /** 单条正文/结果保留多少字符，防止轨迹超过 4 MiB。 */
  maxChars?: number;
}

/** 单条记录上限。轨迹总上限 4 MiB，按 40 条估算，4000 字符足够且不会撑爆。 */
const DEFAULT_MAX_CHARS = 4_000;

function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}…（已截断 ${text.length - max} 字符）`;
}

function parseArguments(raw: string): JsonObject {
  if (!raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as JsonObject;
    return { value: parsed };
  } catch {
    // 模型偶尔给出坏 JSON；轨迹里保留原文，至少能看出它想调什么
    return { _raw: raw };
  }
}

/**
 * 事件流 → 轨迹记录。
 *
 * turn 的语义按平台示例：一轮 = 一次用户请求的全过程，包含中间所有工具往返，
 * 直到助手给出终稿都算同一轮。系统提示固定用 0。所以单题跑分全程都是 turn=1，
 * 只有交互式多轮对话才会递增。
 */
export function buildTrace(events: readonly AgentEvent[], options: BuildTraceOptions): TraceRecord[] {
  const maxChars = options.maxChars ?? DEFAULT_MAX_CHARS;
  // 扩展字段默认关闭：平台对 trace 的校验强度未知，保持旧契约最稳。
  const extra = process.env.KUN_TRACE_EXTRA === "1";
  const records: TraceRecord[] = [];
  const callIndex = new Map<string, { name: string; arguments: JsonObject }>();
  let userTurns = 0;
  let seq = 0;

  const push = (record: Omit<TraceRecord, "seq">): void => {
    records.push({ seq, ...record });
    seq += 1;
  };

  push({
    turn: 0,
    time: options.startedAt,
    role: "system",
    content: clip(options.systemPrompt, maxChars),
  });

  for (const event of events) {
    const time = Number.isFinite(Date.parse(event.ts)) ? Date.parse(event.ts) : options.startedAt;
    const turn = Math.max(1, userTurns);

    switch (event.type) {
      case "session.start":
        break;

      case "user.message":
        // 系统注入的提示（打回/收敛）不是用户发言：开着扩展字段时单独标 kind，
        // 且不递增 turn，避免把一次提问拆成好几轮。
        if (extra && event.origin === "system") {
          push({ turn: Math.max(1, userTurns), time, role: "user", content: clip(event.text, maxChars), kind: "nudge" });
          break;
        }
        userTurns += 1;
        push({
          turn: userTurns,
          time,
          role: "user",
          content: clip(event.text, maxChars),
          ...(extra ? { kind: "user" as const } : {}),
        });
        break;

      case "assistant.message": {
        for (const call of event.toolCalls) rememberCall(callIndex, call);
        push({ turn, time, role: "assistant", content: clip(event.text, maxChars) });
        break;
      }

      case "tool.result": {
        const call = callIndex.get(event.callId);
        push({
          turn,
          time,
          role: "tool",
          name: call?.name ?? event.name,
          arguments: call?.arguments ?? {},
          result: clip(event.content, maxChars),
          ...(extra
            ? {
                ok: event.ok,
                call_id: event.callId,
                kind: (event.origin === "repair" ? "repair" : "tool") as "tool" | "repair",
                ...(typeof event.durationMs === "number" ? { duration_ms: event.durationMs } : {}),
              }
            : {}),
        });
        break;
      }

      case "context.compacted":
        push({
          turn,
          time,
          role: "context",
          content: clip(event.note, maxChars),
          source: "context.compacted",
        });
        break;

      case "turn.end":
        break;
    }
  }

  return records;
}

function rememberCall(
  index: Map<string, { name: string; arguments: JsonObject }>,
  call: ToolCall,
): void {
  index.set(call.id, { name: call.name, arguments: parseArguments(call.arguments) });
}

/** 序列化成 Runner 认的 jsonl：一条一行、没有空行、末尾换行。 */
export function serializeTrace(records: readonly TraceRecord[]): string {
  return records.map((record) => JSON.stringify(record)).join("\n") + "\n";
}

/**
 * 校验轨迹是否满足 Runner 的硬性规则，供本地自测使用。
 * 返回问题列表，空数组代表合格。
 */
export function validateTrace(records: readonly TraceRecord[]): string[] {
  const problems: string[] = [];
  if (records.length === 0) return ["轨迹为空"];

  records.forEach((record, i) => {
    if (record.seq !== i) problems.push(`第 ${i + 1} 条 seq 应为 ${i}，实际 ${record.seq}`);
    if (!Number.isInteger(record.turn) || record.turn < 0) problems.push(`第 ${i + 1} 条 turn 非法`);
    if (!Number.isFinite(record.time) || record.time <= 0) problems.push(`第 ${i + 1} 条 time 非法`);
    if (record.role === "tool") {
      if (!record.name) problems.push(`第 ${i + 1} 条 tool 缺少 name`);
      if (!record.arguments || typeof record.arguments !== "object" || Array.isArray(record.arguments)) {
        problems.push(`第 ${i + 1} 条 tool 的 arguments 不是对象`);
      }
      if (typeof record.result !== "string") problems.push(`第 ${i + 1} 条 tool 缺少 result`);
    } else if (typeof record.content !== "string") {
      problems.push(`第 ${i + 1} 条缺少 content`);
    }
  });

  const first = records[0];
  if (first && first.role !== "system") problems.push("首条应为 system（turn=0）");
  if (records.slice(1).some((record) => record.role === "system")) {
    problems.push("system 记录只应出现在首条");
  }
  return problems;
}