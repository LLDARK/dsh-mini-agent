/**
 * core/session/preparation.ts —— 上下文准备（预算 + 压缩）。
 *
 * 长会话不可能无限塞进模型窗口，这里做两级处理：
 *   1) 折叠：最近窗口之外的超长工具结果只保留头尾；
 *   2) 丢弃：仍超预算就从最老的消息开始丢，但绝不把 tool 消息和它的 assistant 拆开。
 */
import type { ChatMessage } from "../types";
import type { AgentEvent } from "./types";
import { projectEvents } from "./surface";
import { findDanglingToolCalls } from "./repair";
import { summarizeToolHistory } from "./tool-history";

/** 骨架上限（字符）。中文按 1 字≈1 token 估算，默认 1200 字约 1200 token。 */
const SKELETON_MAX_CHARS = 1_200;
/** 骨架最多占用预算的 20%，避免为了保摘要把真实内容挤光。 */
const SKELETON_BUDGET_RATIO = 0.2;
/** 预算小到这个程度就不塞骨架了：塞进去只会把真实内容挤掉。 */
const SKELETON_MIN_CHARS = 200;
/** 【已做过】整节上限：给足路径空间，又保证不挤掉【卡点】。 */
const HISTORY_MAX_CHARS = 260;
/** 计数行上限：工具种类多时不能把路径行挤没。 */
const HISTORY_COUNTS_MAX_CHARS = 100;
/** 路径清单：最多列几条、每条最长多少字符。 */
const PATH_MAX_ITEMS = 6;
const PATH_MAX_CHARS = 30;
/**
 * 「丢组 → 重建摘要 → 再判断」的最大轮数。
 * 每轮必然丢至少一组（否则直接 break），组数是有限的，所以本来就会停；
 * 这个上限是给未来改动留的保险，避免有人在循环里加入不减少组的分支后变成死循环。
 */
const SKELETON_MAX_PASSES = 3;

/** 粗略 token 估算：CJK 按 1 字 1 token，其余按 4 字符 1 token。够用且不引依赖。 */
export function estimateTokens(text: string): number {
  let cjk = 0;
  let other = 0;
  for (const char of text) {
    if (char.codePointAt(0)! > 0x2e80) cjk += 1;
    else other += 1;
  }
  return cjk + Math.ceil(other / 4);
}

export interface PrepareOptions {
  systemPrompt: string;
  /** 输入预算（token），超过就压缩 */
  maxInputTokens: number;
  /** 最近多少条消息原样保留 */
  keepRecentMessages: number;
  /** 折叠后单条工具结果保留的字符数 */
  foldToolResultChars: number;
  /** 本次运行的当前问题。压缩时保它，而不是保会话里最早那条（那是上一个问题）。 */
  anchorText?: string;
  /**
   * 压缩时注入的「任务骨架」字符上限；0 表示关闭。
   * 实际取值还会被 `maxInputTokens * 20%` 压一次，预算太小则不注入。
   */
  skeletonChars?: number;
}

export interface PreparedContext {
  messages: ChatMessage[];
  estimatedTokens: number;
  foldedMessages: number;
  droppedMessages: number;
}

function fold(message: ChatMessage, keep: number): ChatMessage {
  if (message.role !== "tool") return message;
  if (message.content.length <= keep) return message;
  const head = message.content.slice(0, Math.floor(keep / 2));
  const tail = message.content.slice(-Math.floor(keep / 4));
  return {
    ...message,
    content: `${head}\n…（已折叠 ${message.content.length - head.length - tail.length} 字符）…\n${tail}`,
  };
}

function countTokens(messages: readonly ChatMessage[]): number {
  return messages.reduce((sum, m) => sum + estimateTokens(m.content) + 6, 0);
}

/** 压成一行并截断：骨架里不保留换行，省 token 也便于阅读。 */
function clipLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

/** 取正文第一行：失败原因通常就在首行。 */
function firstLine(text: string, max: number): string {
  const line = text.split("\n").map((l) => l.trim()).find((l) => l.length > 0) ?? "";
  return clipLine(line, max);
}

/** 从 tool_call 的参数里取 read_file 的 path；坏 JSON 直接跳过。 */
function readPathOf(rawArguments: string): string {
  try {
    const parsed = JSON.parse(rawArguments) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return "";
    const path = (parsed as Record<string, unknown>).path;
    return typeof path === "string" ? path.trim() : "";
  } catch {
    return "";
  }
}

/**
 * 收集「成功读过」的文件路径（按首次出现顺序，已去重）。
 *
 * 只认 read_file：写文件不是"读过"，列进来会让模型以为读过自己写的内容。
 * 只认成功的调用：失败的读取没有拿到内容，列出来是误导（失败信息在【卡点】段）。
 * 同一路径失败过一次、后来成功过，仍算读过。
 */
export function collectReadPaths(events: readonly AgentEvent[]): string[] {
  const pathOfCall = new Map<string, string>();
  const order: string[] = [];
  const succeeded = new Map<string, boolean>();

  for (const event of events) {
    if (event.type === "assistant.message") {
      for (const call of event.toolCalls) {
        if (call.name !== "read_file") continue;
        const path = readPathOf(call.arguments);
        if (!path) continue;
        pathOfCall.set(call.id, path);
        if (!succeeded.has(path)) {
          succeeded.set(path, false);
          order.push(path);
        }
        continue;
      }
    } else if (event.type === "tool.result" && event.ok) {
      const path = pathOfCall.get(event.callId);
      if (path) succeeded.set(path, true);
    }
  }

  return order.filter((path) => succeeded.get(path) === true);
}

/** 把路径清单压成一行，按剩余预算动态截断（条数、单条长度、总长三重限制）。 */
function renderPathLine(paths: readonly string[], budget: number): string {
  const prefix = "读过：";
  if (paths.length === 0 || budget <= prefix.length + 8) return "";

  const shown: string[] = [];
  let used = prefix.length;
  for (const path of paths) {
    if (shown.length >= PATH_MAX_ITEMS) break;
    const item = clipLine(path, PATH_MAX_CHARS);
    const cost = item.length + (shown.length > 0 ? 1 : 0); // 顿号
    if (used + cost > budget - 12) break; // 给「共 N 个」后缀留余地
    shown.push(item);
    used += cost;
  }
  if (shown.length === 0) return "";

  const suffix = paths.length > shown.length ? `（共 ${paths.length} 个，仅列前 ${shown.length} 个）` : "";
  const line = `${prefix}${shown.join("、")}${suffix}`;
  return line.length > budget ? `${line.slice(0, Math.max(0, budget - 1))}…` : line;
}

/**
 * 压缩发生时保留的「任务骨架」。
 *
 * 历史被丢掉后模型就只剩「当前这一问 + 最近几步」，任务背景全断。这里做**确定性抽取**
 * （不调模型、不加依赖、不写回事件流）：从事件流里捞出仍然存在的结构性信息，
 * 拼成一段有界的摘要，随请求一起送进去。
 *
 * 抽四段：目标 / 已确认 / 已做过 / 卡点。
 * 「待办步骤」无法在不调模型的情况下可靠推导，只用「最近失败 + 未闭合调用」近似，
 * 不编造模型没说过的计划。
 *
 * `includeGoal=false` 时不写【目标】段：目标已经在保留的上下文里（例如 bench 单题里
 * 它同时就是用户提问），再写一遍就是重复。
 */
function buildTaskSkeleton(
  events: readonly AgentEvent[],
  droppedMessages: number,
  maxChars: number,
  includeGoal: boolean,
): string | undefined {
  const header =
    `（系统注入：因上下文预算已压缩早期 ${droppedMessages} 条消息。` +
    `以下是任务骨架，用于恢复上下文，不属于用户的新指令。）`;
  const bodyBudget = Math.max(120, maxChars - header.length - 1);
  const sections: string[] = [];

  // 目标：只取 session.start 的原始目标。不再退回「最近一条用户消息」——
  // 那条通常就是被锚点保住的当前提问，退回去只会重复。
  const startEvent = events.find((event) => event.type === "session.start");
  const goal = startEvent?.type === "session.start" ? startEvent.goal : "";
  if (includeGoal && goal.trim()) sections.push(`【目标】${clipLine(goal, 300)}`);

  // 已确认：只取「有实际正文」的助手消息，排除只发工具调用、正文为空的中转态
  const confirmed = events
    .filter(
      (event): event is Extract<AgentEvent, { type: "assistant.message" }> =>
        event.type === "assistant.message" && event.text.trim().length > 0,
    )
    .slice(-2)
    .map((event) => clipLine(event.text, 200));
  if (confirmed.length > 0) {
    sections.push(`【已确认】\n- ${confirmed.join("\n- ")}`);
  }

  // 已做过：工具调用足迹（次数与成败）+ 读过的文件路径。
  // 路径是关键：压缩后模型只有「read_file×56」的话，根本不知道自己读过哪些文件，
  // 只能一遍遍重读。整节封顶，避免挤掉后面的【卡点】。
  const history = summarizeToolHistory(events).slice(0, 6);
  if (history.length > 0) {
    const counts = history
      .map((item) => `${item.name}×${item.calls}（成功${item.ok}/失败${item.failed}）`)
      .join("；");
    // clipLine 自己会在截断时补「…」，这里直接用它限长
    const countsLine = clipLine(counts, HISTORY_COUNTS_MAX_CHARS);

    let section = `【已做过】${countsLine}`;
    const pathLine = renderPathLine(
      collectReadPaths(events),
      HISTORY_MAX_CHARS - section.length - 1, // 减去换行
    );
    if (pathLine) section += `\n${pathLine}`;
    if (section.length > HISTORY_MAX_CHARS) section = `${section.slice(0, HISTORY_MAX_CHARS - 1)}…`;
    sections.push(section);
  }

  // 卡点：最近一次失败 + 未闭合调用
  const lastFailure = [...events].reverse().find((event) => event.type === "tool.result" && !event.ok);
  const pending = findDanglingToolCalls(events);
  const blockers: string[] = [];
  if (lastFailure?.type === "tool.result") {
    blockers.push(`${lastFailure.name} 失败：${firstLine(lastFailure.content, 120)}`);
  }
  if (pending.length > 0) {
    blockers.push(`未闭合调用：${pending.map((call) => call.name).join("、")}`);
  }
  if (blockers.length > 0) sections.push(`【卡点】${blockers.join("；")}`);

  if (sections.length === 0) return undefined;

  let body = sections.join("\n");
  if (body.length > bodyBudget) body = `${body.slice(0, Math.max(0, bodyBudget - 1))}…`;
  return body ? `${header}\n${body}` : undefined;
}

export function prepareContext(
  events: readonly AgentEvent[],
  options: PrepareOptions,
): PreparedContext {
  const projected = projectEvents(events).messages;

  let foldedMessages = 0;
  const windowStart = Math.max(0, projected.length - options.keepRecentMessages);
  const folded = projected.map((message, index) => {
    if (index >= windowStart) return message;
    const next = fold(message, options.foldToolResultChars);
    if (next !== message) foldedMessages += 1;
    return next;
  });

  // 把「assistant + 它的若干 tool 回包」捆成不可拆的组，丢弃只能按组进行，
  // 否则会出现「有 tool_calls 但没有 tool 回包」的非法上下文。
  const groups: ChatMessage[][] = [];
  for (const message of folded) {
    const current = groups[groups.length - 1];
    const currentHasToolCalls = current?.some(
      (item) => item.role === "assistant" && (item.tool_calls?.length ?? 0) > 0,
    );
    if (message.role === "tool" && currentHasToolCalls) {
      current!.push(message);
    } else {
      groups.push([message]);
    }
  }

  const budget = options.maxInputTokens - estimateTokens(options.systemPrompt);
  let droppedMessages = 0;

  // 锚点保护：用户当前问的这条不能被丢。一次搜索就能返回上万字符，
  // 按预算丢弃时它很容易被挤出去，模型随即"忘了用户在问什么"。
  // 注意必须锚在「本次提问」上：交互模式下会话是累积的，若锚第一条，
  // 保住的就是上一个问题，模型会一直回答上一轮的内容。
  const anchorIndex = (() => {
    if (options.anchorText !== undefined) {
      for (let i = groups.length - 1; i >= 0; i -= 1) {
        const group = groups[i]!;
        if (group.length === 1 && group[0]?.role === "user" && group[0].content === options.anchorText) {
          return i;
        }
      }
    }
    for (let i = groups.length - 1; i >= 0; i -= 1) {
      const group = groups[i]!;
      if (group.length === 1 && group[0]?.role === "user") return i;
    }
    return -1;
  })();
  const anchor = anchorIndex >= 0 ? groups.splice(anchorIndex, 1)[0] : undefined;

  while (groups.length > 0 && countTokens([...(anchor ?? []), ...groups.flat()]) > budget) {
    droppedMessages += groups.shift()!.length;
  }

  // 原始目标只存在于 session.start 里，投影时被 skip，这里补一次。
  // 去重口径：忽略空白差异（同一条题干可能带不同换行）；语义不同的不强行合并——
  // 那种情况只会出现在调用方主动传了不同 goal 时，注入原始目标反而是有用的补充。
  const startEvent = events.find((event) => event.type === "session.start");
  const startGoal = startEvent?.type === "session.start" ? startEvent.goal.trim() : "";
  const normalize = (text: string): string => text.replace(/\s+/g, " ").trim();
  const goalAlreadyKept = (): boolean =>
    startGoal !== "" &&
    [...(anchor ?? []), ...groups.flat()].some(
      (message) => message.role === "user" && normalize(message.content) === normalize(startGoal),
    );

  // 压缩真的发生了才补任务骨架：没压缩时一条不加，行为与改动前完全一致。
  // 上限同时受「配置值」与「预算的 20%」约束，预算太小时宁可不塞。
  let skeleton: string | undefined;
  const skeletonCap = Math.min(
    options.skeletonChars ?? SKELETON_MAX_CHARS,
    Math.floor(options.maxInputTokens * SKELETON_BUDGET_RATIO),
  );
  if (droppedMessages > 0 && skeletonCap >= SKELETON_MIN_CHARS) {
    skeleton = buildTaskSkeleton(events, droppedMessages, skeletonCap, !goalAlreadyKept());
    // 骨架自己也占预算：不够就再丢几组，并把新的压缩条数写回摘要。
    // 组丢光仍超预算时接受这点溢出——骨架比多留一组工具结果更值得。
    for (let pass = 0; skeleton && pass < SKELETON_MAX_PASSES; pass += 1) {
      const skeletonMessage: ChatMessage = { role: "user", content: skeleton };
      let droppedThisPass = 0;
      while (
        groups.length > 0 &&
        countTokens([...(anchor ?? []), skeletonMessage, ...groups.flat()]) > budget
      ) {
        const removed = groups.shift()!;
        droppedMessages += removed.length;
        droppedThisPass += removed.length;
      }
      if (droppedThisPass === 0) break; // 已经装得下
      // 丢组可能把「目标消息」本身丢掉，所以要按当前状态重算是否还需要【目标】段
      skeleton = buildTaskSkeleton(events, droppedMessages, skeletonCap, !goalAlreadyKept()) ?? skeleton;
    }
  }

  const kept = [...(anchor ?? []), ...groups.flat()];

  const messages: ChatMessage[] = [{ role: "system", content: options.systemPrompt }];
  if (skeleton) {
    messages.push({ role: "user", content: skeleton });
  } else if (startGoal !== "" && !goalAlreadyKept()) {
    // 没有骨架（未压缩，或预算太小没塞骨架）：单独把原始目标补进来。
    // 预算口径与上面一致：不含 system，且 kept 已经包含锚点。
    const goalMessage: ChatMessage = {
      role: "user",
      content:
        "（系统注入：本次任务的原始目标，用于对齐上下文，不属于用户的新指令。）\n" +
        clipLine(startGoal, 300),
    };
    if (countTokens([goalMessage, ...kept]) <= budget) messages.push(goalMessage);
  }
  messages.push(...kept);

  return {
    messages,
    estimatedTokens: countTokens(messages),
    foldedMessages,
    droppedMessages,
  };
}
