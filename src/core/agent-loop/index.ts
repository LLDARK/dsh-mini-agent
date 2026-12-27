/**
 * core/agent-loop/index.ts —— agent 主循环，harness 的心脏。
 *
 * 每一轮的固定动作：
 *   准备上下文（读事件 → 投影 → 压缩）→ 调模型 → 记事件
 *   → 有工具调用就逐个执行并回填结果 → 没有就结束。
 * 循环里不保存任何对话状态，所有状态都在 Session 的事件流里，所以随时可以中断重放。
 */
import type { LlmProvider, LlmReply, ToolCall, ToolSchema } from "../types";
import type { AgentEvent } from "../session/types";
import { prepareContext, type PrepareOptions } from "../session/preparation";
import { buildRepairDrafts } from "../session/repair";
import { LoopGuard } from "../session/tool-history";
import { Session } from "../session";
import { envInt } from "../env";

/**
 * 闸门打回不再设 30s 时间门槛：曾设过，结果把 79–90s 才给答案的题（E1/E13/E17）全拦掉了。
 * 现在只要还没到 outOfTime（100.5s）就允许打回；在途请求由 deadline guard 在 100.5s
 * 截断并转 finalTurn（还剩 46.5s）兜底，所以不会因此超时。
 */
const NUDGE_MIN_REMAINING_MS = 0;

/** 整个 run 的终稿打回总上限（各类闸门仍各最多一次）。连续打回易把答案改偏。 */
const MAX_FINAL_NUDGES = 1;
import { buildSystemPrompt } from "../system-prompt";
import { ToolRegistry } from "../tools/registry";
import { classifySource } from "../tools/web-search";

/** 系统提示词的动态输入：工具清单、预算、已用检索次数都随轮次变化。 */
export interface SystemPromptContext {
  workspace: string;
  tools: ToolSchema[];
  maxTurns: number;
  model: string;
  searchesUsed: number;
  deadlineAt?: number;
}

export type SystemPromptBuilder = (context: SystemPromptContext) => string;

export interface AgentLoopOptions {
  provider: LlmProvider;
  registry: ToolRegistry;
  session: Session;
  workspace: string;
  maxTurns?: number;
  maxInputTokens?: number;
  keepRecentMessages?: number;
  /** 检索类工具的总调用次数上限，超出后不再执行，改为回灌「该收尾了」 */
  searchBudget?: number;
  /**
   * 墙钟截止时间（毫秒时间戳）。跑分单题有硬超时，到了这个点必须用已有信息作答，
   * 否则进程被 Runner 杀掉，连结果块都来不及输出。
   */
  deadlineAt?: number;
  /** 截止前预留多少毫秒用于「强制收尾」的那一次模型请求。 */
  finalReserveMs?: number;
  /** 自定义系统提示词；不传就用交互模式的 Geass 提示词。 */
  systemPrompt?: SystemPromptBuilder;
  /** 是否启用「交付物兜底」（文件/链接/图片）。跑分模式关掉，那边只考答案。 */
  deliverables?: boolean;
  /** 是否启用「检索饱和」提示。跑分模式关掉：那句提示是给找链接的场景写的， */
  /** 对「必须给出一个事实答案」的题，等于劝模型放弃。 */
  saturationNudge?: boolean;
  /** 模型交出「没找到 / 无法确定」这类放弃性答复时，不采纳，要求它改交最可能的结论。 */
  rejectGiveUp?: boolean;
  /**
   * 跑分专用：事实型答案却一次工具都没调用时，打回一次要求先核验。
   * 交互模式下用户可能只是闲聊，不适用。
   */
  toolFreeGuard?: boolean;
  /**
   * 渐进式披露：初始只暴露 coreTools 里的工具，其余工具由模型通过 load_tools 按需启用。
   * 不传/为 false 时保持旧行为（全部工具一次性暴露）。
   */
  progressiveTools?: boolean;
  /** 渐进式披露开启时，一开始就暴露的工具名。 */
  coreTools?: string[];
  /** 把 provider 返回的 reasoning 落进 session，仅作审计证据（不投影、不进请求）。 */
  persistReasoning?: boolean;
  /** 专名核验（entityNudge）：默认开。它按「字面出现在证据里」判断，翻译/品牌/表头都会误报，bench 里关掉。 */
  entityGuard?: boolean;
  log?: (line: string) => void;
  sessionDir?: string;
}

export interface RunResult {
  text: string;
  turns: number;
  toolCalls: number;
  reason: "completed" | "max-turns" | "error" | "cancelled";
  /** 本次运行真正落盘的文件。CLI 用它兜底输出可点击链接，不依赖模型自己在回答里写。 */
  files: WrittenFile[];
  /** 用户明确要链接、但回答里一个地址都没有时的兜底搜索入口。 */
  links: SuggestedLink[];
}

export interface WrittenFile {
  path: string;
  url: string;
}

export interface SuggestedLink {
  label: string;
  url: string;
}

/** 检索类工具：命中调用预算后不再执行，避免为了一个目标换词换到轮数耗尽。 */
const SEARCH_TOOLS = new Set(["web_search", "image_search", "web_fetch", "fetch_page"]);

/**
 * 单工具硬上限。图片搜索尤其要早停：搜不到就是搜不到，反复换词只是把几十秒拖成几分钟。
 * 网页搜索允许查得多一些，因为多源核对确实需要次数。
 */
/** 渐进式披露用的元工具名：不在注册表里，由主循环直接处理。 */
const LOAD_TOOLS_NAME = "load_tools";
/** load_tools 的 schema：模型看到它就知道还有别的工具可以按需启用。 */
const LOAD_TOOLS_SCHEMA: ToolSchema = {
  name: LOAD_TOOLS_NAME,
  description:
    "按需查看并启用更多工具（渐进式披露）：不传参数时列出所有可启用的工具名与用途；传 names 启用这些工具，启用后之后每轮都能直接调用它们。",
  parameters: {
    type: "object",
    properties: {
      names: { type: "array", items: { type: "string" }, description: "要启用的工具名，可一次给多个" },
    },
    additionalProperties: false,
  },
};
const TOOL_BUDGET_CAP: Record<string, number> = { image_search: 8 };

/**
 * 默认预算。都刻意给得宽：V4.1-Flash 有 1M 上下文，真正卡住体验的是"预算太小导致
 * 查一半就被迫收尾"，而不是请求太贵。需要收紧时用 KUN_MAX_TURNS /
 * KUN_MAX_INPUT_TOKENS / KUN_SEARCH_BUDGET 覆盖，不必改代码。
 */
const DEFAULTS = {
  maxTurns: 20,
  maxInputTokens: 200_000,
  keepRecentMessages: 30,
  foldToolResultChars: 3_000,
  searchBudget: 20,
  /** 同参数重复调用超过这个次数才拦截：允许「重试一次」，第 3 次才算原地打转 */
  repeatThreshold: 3,
  /** 截止前留给收尾请求的时间：一次完整调用通常 10~30 秒。 */
  finalReserveMs: 25_000,
};

export class AgentLoop {
  private readonly provider: LlmProvider;
  private readonly registry: ToolRegistry;
  private readonly session: Session;
  private readonly workspace: string;
  private readonly maxTurns: number;
  private readonly contextOptions: Omit<PrepareOptions, "systemPrompt">;
  private readonly log: (line: string) => void;
  private readonly guard: LoopGuard;
  private readonly searchBudget: number;
  private readonly deadlineAt: number | undefined;
  private readonly finalReserveMs: number;
  private readonly buildPrompt: SystemPromptBuilder;
  private readonly deliverables: boolean;
  private readonly saturationNudge: boolean;
  private readonly rejectGiveUp: boolean;
  private readonly toolFreeGuard: boolean;
  private readonly entityGuard: boolean;
  private readonly progressiveTools: boolean;
  private readonly coreTools: string[];
  /** 本轮已启用的工具名（progressiveTools 开启时使用）；非渐进模式为 null。 */
  private exposedTools: Set<string> | null = null;
  private readonly persistReasoning: boolean;
  /** 单个站点连续失败次数：用于在失败结果里提示「别再换路径重试」。 */
  private readonly hostFailures = new Map<string, number>();
  /** 日志回调抛异常被吞掉的次数。观测用：兜底行为不变，但不再完全静默。 */
  private droppedLogs = 0;
  /** 本次运行已经用掉的检索次数，写进系统提示词里让模型自己配平。 */
  private searchesUsed = 0;

  constructor(options: AgentLoopOptions) {
    this.provider = options.provider;
    this.registry = options.registry;
    this.session = options.session;
    this.workspace = options.workspace;
    this.maxTurns = options.maxTurns ?? envInt("KUN_MAX_TURNS", DEFAULTS.maxTurns);
    this.log = options.log ?? (() => {});
    this.guard = new LoopGuard(DEFAULTS.repeatThreshold);
    this.searchBudget = options.searchBudget ?? envInt("KUN_SEARCH_BUDGET", DEFAULTS.searchBudget);
    this.deadlineAt = options.deadlineAt;
    this.finalReserveMs = options.finalReserveMs ?? DEFAULTS.finalReserveMs;
    this.deliverables = options.deliverables !== false;
    this.saturationNudge = options.saturationNudge !== false;
    this.rejectGiveUp = options.rejectGiveUp === true;
    this.toolFreeGuard = options.toolFreeGuard === true;
    this.entityGuard = options.entityGuard !== false;
    this.progressiveTools = options.progressiveTools === true;
    this.coreTools = options.coreTools ?? [];
    this.persistReasoning = options.persistReasoning === true;
    this.buildPrompt =
      options.systemPrompt ??
      ((context) =>
        buildSystemPrompt({
          workspace: context.workspace,
          tools: context.tools,
          maxTurns: context.maxTurns,
          model: context.model,
        }));
    this.contextOptions = {
      maxInputTokens: options.maxInputTokens ?? envInt("KUN_MAX_INPUT_TOKENS", DEFAULTS.maxInputTokens),
      keepRecentMessages: options.keepRecentMessages ?? envInt("KUN_KEEP_RECENT", DEFAULTS.keepRecentMessages),
      foldToolResultChars: envInt("KUN_FOLD_CHARS", DEFAULTS.foldToolResultChars),
    };
  }

  async run(goal: string, signal?: AbortSignal, images?: string[]): Promise<RunResult> {
    if (this.session.filter("session.start").length === 0) {
      this.session.append({
        type: "session.start",
        goal,
        model: this.provider.name,
        workspace: this.workspace,
      });
    }
    this.session.append({
      type: "user.message",
      text: goal,
      ...(images && images.length > 0 ? { images } : {}),
    });
    // 死循环判定只对「本次目标」有效。交互模式下 agent 实例被复用，
    // 不清空的话上一轮的调用签名会残留，新问题第一次同样调用就被当成重复拦掉。
    this.guard.reset();
    this.hostFailures.clear();
    this.searchesUsed = 0;
    this.exposedTools = this.progressiveTools ? new Set(this.coreTools) : null;

    let turns = 0;
    let toolCalls = 0;
    let lastText = "";
    const files: WrittenFile[] = [];
    // 统一的「交付物」契约：用户说的是"给我个链接 / 文件 / 图"，而模型很容易把它理解成
    // "讲清楚这件事"，于是只回一段说明。这里先识别要交付什么，每个收尾点再校验一次，
    // 缺了就补一轮；补不上再机械兜底（文件补 file://、链接补平台搜索入口）。
    const wanted = this.deliverables ? detectDeliverables(goal) : [];
    let nudged = false;
    let gaveUps = 0;
    const counts = new Map<string, number>();
    // 检索饱和判定：连续几轮都拿不到新链接，说明再换源也没用
    const seenUrls = new Set<string>();
    let dryRetrievals = 0;
    // 「只搜不抓」检测：连续搜索却没打开任何页面，是"摘要驱动作答"的典型征兆。
    let searchesSinceFetch = 0;
    /** 距上次「抓取尝试」（含失败）的搜索次数；用于失败后的收敛。 */
    let searchesSinceLastFetchAttempt = 0;
    let fetchAttempts = 0;
    /** 成功抓取的次数（ok=true）。 */
    let fetchedOk = 0;
    let candidates: ScoredCandidate[] = [];
    /** view_image 加载的图片：下一轮以图片消息补给模型。 */
    let pendingImages: string[] = [];
    /** 题面里指定的目标日期：用于给工具结果加时效提示、并在收尾时核对数据日期。 */
    const targetDate = parseDateIn(goal);
    let fetchNudgeSent = false;
    let convergeSent = false;
    let unverifiedNudgeSent = false;
    /** 专名核验只打回一次。 */
    let entityNudgeSent = false;
    /** 时效核对只打回一次。 */
    let staleNudgeSent = false;
    /** 零工具事实答案只打回一次。 */
    let toolFreeNudgeSent = false;
    /** 表格题「NA/空格太多」只打回一次。 */
    let tableGateSent = false;
    /** 答案自认「仅凭/推测/未核实」的裸猜，只打回一次。 */
    let guessGateSent = false;
    /** 枚举题（所有/全部/有哪些）清单过短，只打回一次。 */
    let enumerationNudgeSent = false;
    /** 表格形状（列名 / 年份行数）不对，只打回一次。 */
    let tableShapeGateSent = false;
    /** 图片题没用 view_image / ocr 看过图，只打回一次。 */
    let imageGateSent = false;
    /** 多线索/多条件题没逐条核验，只打回一次。 */
    let clueGateSent = false;
    /** 全量/表格题没用 enumerate_list / crawl_site 翻完整列表，只打回一次。 */
    let listToolGateSent = false;
    /** 非表格答案太长（带解释/过程），只打回一次。 */
    let verbosityGateSent = false;
    /**
     * 本轮 assistant.message 在事件流里的下标。热路径补兜底时只扫这之后的事件，
     * 把每轮 O(全会话) 的扫描降到 O(本轮事件)。
     */
    let turnStartIndex = 0;
    const withLinks = (text: string): SuggestedLink[] =>
      // 图片类请求只认真实图片直链；找不到时宁可如实说没找到，也不拿平台搜索页冒充交付物。
      wanted.includes("link") && !wanted.includes("image") && !hasUrl(text) ? buildSearchLinks(goal) : [];

    // 取消时统一从这里收尾：补齐可能悬空的工具结果，落一条 cancelled 事件，再干净返回。
    const cancelled = (): RunResult => {
      this.closePendingCalls("cancelled", "用户中断，未返回结果");
      this.session.append({ type: "turn.end", reason: "cancelled", turns });
      this.safeLog("[loop] 当前回合已取消");
      return { text: lastText, turns, toolCalls, reason: "cancelled", files, links: [] };
    };

    if (signal?.aborted) return cancelled();

    try {
      for (let turn = 1; turn <= this.maxTurns; turn += 1) {
        if (signal?.aborted) return cancelled();

        // 时间预算优先于轮数预算：宁可少查一轮，也不能让进程被 Runner 杀掉。
        if (this.outOfTime()) {
          this.log(`[loop] 时间预算已用尽（第 ${turn} 轮前），强制收尾`);
          const forced = await this.finalTurn(goal, this.finalInstruction(), signal);
          if (forced) lastText = forced;
          if (signal?.aborted) return cancelled();
          this.session.append({ type: "turn.end", reason: "completed", turns });
          return { text: lastText, turns, toolCalls, reason: "completed", files, links: withLinks(lastText) };
        }

        turns = turn;
        this.repairIfNeeded();

        // 最后一轮：不再给工具，强制收尾——避免把轮数全花在工具调用上却没写答案
        if (turn >= this.maxTurns) {
          const forced = await this.finalTurn(
            goal,
            "（系统提示）这是最后一轮，不要再调用任何工具。请立即根据上面已经拿到的全部信息直接给出最终结论；信息不全也要给出最可能的结论，不要只回「无法确定」。",
            signal,
          );
          if (forced) lastText = forced;
          if (signal?.aborted) return cancelled();
          break;
        }

        const prepared = this.prepare(goal);
        this.log(
          `[turn ${turn}] context ${prepared.messages.length} 条消息 / ~${prepared.estimatedTokens} tokens`,
        );

        // 给本轮模型请求加一个「到 outOfTime 阈值就中断」的护栏：
        // 慢请求若跨过阈值才返回，剩下的时间可能不够做收尾（会被 backstop 杀掉）。
        let turnAbort: AbortController | undefined;
        let turnTimer: ReturnType<typeof setTimeout> | undefined;
        let turnSignal: AbortSignal | undefined = signal;
        if (this.deadlineAt !== undefined) {
          const msLeft = Math.max(50, this.deadlineAt - this.finalReserveMs - Date.now());
          turnAbort = new AbortController();
          turnSignal = signal ? AbortSignal.any([signal, turnAbort.signal]) : turnAbort.signal;
          turnTimer = setTimeout(() => turnAbort?.abort(), msLeft);
        }

        let reply: LlmReply;
        try {
          reply = await this.provider.chat(
            {
              messages: prepared.messages,
              tools: this.visibleSchemas(),
            },
            turnSignal,
          );
        } catch (error) {
          if (turnAbort?.signal.aborted && !signal?.aborted) {
            this.log("[loop] 时间预算用尽（本轮模型请求被截断），强制收尾");
            const forced = await this.finalTurn(goal, this.finalInstruction(), signal);
            if (forced) lastText = forced;
            if (signal?.aborted) return cancelled();
            this.session.append({ type: "turn.end", reason: "completed", turns });
            return { text: lastText, turns, toolCalls, reason: "completed", files, links: withLinks(lastText) };
          }
          throw error;
        } finally {
          if (turnTimer) clearTimeout(turnTimer);
        }

        // 记录本轮边界：从这里开始的事件才可能包含本轮的 tool_call
        turnStartIndex = this.session.all.length;
        this.session.append({
          type: "assistant.message",
          text: reply.text,
          toolCalls: reply.toolCalls,
          ...(this.persistReasoning && reply.reasoning
            ? { reasoning: reply.reasoning.slice(0, REASONING_MAX_CHARS) }
            : {}),
        });
        lastText = reply.text;

        // 思考过程单独输出，UI 层会渲染成灰色"深度思考"块（类似 DeepSeek C 端）
        if (reply.reasoning) this.log(`[reasoning] ${reply.reasoning}`);
        if (reply.text) this.log(`[turn ${turn}] assistant: ${clip(reply.text, 160)}`);

        if (reply.toolCalls.length === 0) {
          // 时间保护 + 全局上限：整个 run 最多打回 MAX_FINAL_NUDGES 次（已打回过的次数按 session 里的核验消息计）。
          const finalGateNudges = this.session
            .filter("user.message")
            .filter((event) => event.text.includes("系统收尾核验")).length;
          const canNudge = this.enoughTimeForNudge() && finalGateNudges < MAX_FINAL_NUDGES;
          // 零工具事实答案：一次检索都没做却给出事实结论，等于凭记忆作答。
          // 打回一次要求先核验；第二次仍然零工具就放行，但标注「未经检索」。
          if (
            canNudge &&
            this.toolFreeGuard &&
            toolCalls === 0 &&
            !toolFreeNudgeSent &&
            reply.text.trim().length > 0 &&
            looksLikeFactualAnswer(reply.text)
          ) {
            toolFreeNudgeSent = true;
            this.session.append({
              type: "user.message",
              text:
                "（系统收尾核验，不是用户发言）不要向用户道歉，也不要提及「上一条 / 你说得对」——用户只看得到最终结论。请直接给出修正后的最终结论：你本次没有调用任何检索工具，不能直接凭记忆下事实结论。" +
                "请至少调用 1 次 web_search 或 fetch_page 核验关键实体/数字后再收尾，不得直接重复原答案。",
            });
            this.log("[loop] 零工具事实答案，已要求先检索核验");
            continue;
          }
          // 跑分模式：不接受「没找到 / 无法确定」这种放弃性答复——那等于主动弃题。
          // 退回一轮，要求它把已经查到的证据里最可能的结论写出来。
          if (canNudge && this.rejectGiveUp && gaveUps < 1 && isGiveUpAnswer(reply.text)) {
            gaveUps += 1;
            this.session.append({
              type: "user.message",
              text:
                "（系统收尾核验，不是用户发言）不要向用户道歉，也不要提及「上一条 / 你说得对」——用户只看得到最终结论。请直接给出修正后的最终结论：这个答复等于放弃，这等于放弃交付。" +
                "只给最可能的答案本身（一个值或一句话），不要写依据、不确定点或解释，不要道歉。禁止编造数字。",
            });
            this.log("[loop] 检测到放弃性答复，要求改交最可能的结论");
            turn -= 1; // 这一轮不算数
            continue;
          }
          // 收尾前的证据检查：一次页面都没打开却给出确定结论，打回一次，
          // 要求打开 1 个候选核验，或在结论里标注「仅二手摘要」。最多一次。
          if (
            canNudge &&
            !unverifiedNudgeSent &&
            fetchAttempts === 0 &&
            candidates.length > 0 &&
            reply.text.trim().length > 0 &&
            !isGiveUpAnswer(reply.text)
          ) {
            unverifiedNudgeSent = true;
            this.session.append({
              type: "user.message",
              text:
                "（系统收尾核验，不是用户发言）不要向用户道歉，也不要提及「上一条 / 你说得对」——用户只看得到最终结论。请直接给出修正后的最终结论：你这次一次页面都没打开。要么打开 1 个候选页核验后重答：\n" +
                `${pickBestCandidate(candidates)}\n` +
                "要么在结论里明确写「仅二手摘要，未核实」。",
            });
            this.log("[loop] 收尾未抓取任何页面，已要求核验或标注二手");
            continue;
          }
          // 专名核验：结论里写了具体学校/机构/地名，但本次检索与抓取的内容里从没出现过，
          // 多半是参数记忆补出来的。打回一次，要求核验或改成「未核实」。
          if (canNudge && this.entityGuard && !entityNudgeSent && reply.text.trim().length >= 8) {
            const evidence = this.session.all
              .filter((event): event is Extract<AgentEvent, { type: "tool.result" }> => event.type === "tool.result")
              .map((event) => event.content)
              .join("\n");
            if (evidence.length > 0) {
              const unsupported = findUnsupportedEntities(reply.text, evidence);
              if (unsupported.length > 0) {
                entityNudgeSent = true;
                this.session.append({
                  type: "user.message",
                  text:
                    `（系统收尾核验，不是用户发言）不要向用户道歉，也不要提及「上一条 / 你说得对」——用户只看得到最终结论。请直接给出修正后的最终结论：结论里的「${unsupported[0]}」在本次检索/抓取的内容里从未出现过。` +
                    "要么重抓来源核验，要么把它删掉或改成「未核实」。",
                });
                this.log(`[loop] 答案含未见于证据的专名：${unsupported[0]}，已打回`);
                continue;
              }
            }
          }
          // 时效核对：题目要「截至某日」，答案却用了一个明显更早的数据日期。
          // 只认「截至/数据/快照…+日期」这种带标记的写法，避免把发布日期当数据日期。
          if (canNudge && !staleNudgeSent) {
            const stale = staleDataDate(goal, reply.text);
            if (stale) {
              staleNudgeSent = true;
              this.session.append({
                type: "user.message",
                text:
                  "（系统收尾核验，不是用户发言）结论里的数据日期是 " +
                  `${stale.dataDate}，比任务要求的 ${stale.target} 早了 ${stale.days} 天。` +
                  "请换用更接近该日期的来源重新确认；确实拿不到更新数据时，必须在结论里写明数据截止日，不能把旧数据当成当前值。",
              });
              this.log(`[loop] 答案数据日期落后 ${stale.days} 天，已要求换更新来源`);
              continue;
            }
          }
          // 表格题闸门：题目明确要表格，但终稿有较多 NA / 空单元格 → 打回一次，
          // 要求用工具把整张表补全（期末 17–20 四道表格题曾大面积 NA）。
          if (canNudge && !tableGateSent && isTableTaskGoal(goal)) {
            const holes = tableHoleStats(reply.text);
            if (holes && holes.cells >= 6 && holes.missing / holes.cells > 0.15) {
              tableGateSent = true;
              this.session.append({
                type: "user.message",
                text:
                  `（系统收尾核验，不是用户发言）你的表格里 ${holes.cells} 个单元格中有 ${holes.missing} 个是 NA/空。` +
                  "题目要求不得省略、每格都要有内容：请用 crawl_site / enumerate_list / fetch_page（可调大 max_chars 或用 offset）" +
                  "把同一张权威源整表读全再填；确实查不到的才写占位。",
              });
              this.log(`[loop] 表格有 ${holes.missing}/${holes.cells} 格为空，已要求补表`);
              turn -= 1;
              continue;
            }
          }
          // 表格形状闸门：列名是否按题目要求、年份区间行数是否够 → 打回一次
          if (canNudge && !tableShapeGateSent && isTableTaskGoal(goal) && reply.text.includes("|")) {
            const issues: string[] = [];
            const expected = expectedColumnsFromGoal(goal);
            if (expected.length > 0) {
              const missingCols = missingTableColumns(reply.text, expected);
              if (missingCols.length > 0) issues.push("表头缺少列：" + missingCols.join("、"));
            }
            const range = yearRangeFromGoal(goal);
            if (range) {
              const rows = tableDataRowCount(reply.text);
              const need = range[1] - range[0] + 1;
              if (rows !== null && rows < need) {
                issues.push(`${range[0]}–${range[1]} 至少应有 ${need} 年（每年至少一行），你只有 ${rows} 行`);
              }
            }
            if (issues.length > 0) {
              tableShapeGateSent = true;
              this.session.append({
                type: "user.message",
                text:
                  "（系统收尾核验，不是用户发言）你的表格形状不符合题目要求：" + issues.join("；") + "。 " +
                  "请按题目给的列名逐字对齐表头，把缺的年份/行补全（可用 crawl_site / enumerate_list / fetch_page 调大 max_chars 或 offset 续读），再输出整张表。",
              });
              this.log(`[loop] 表格形状不对：${issues.join("；")}`);
              turn -= 1;
              continue;
            }
          }
          // 图片题闸门：附件图题但没用 view_image / ocr 看过细节 → 打回一次，
          // 要求「读图 → 写出实体词 → 再检索核实」。
          if (
            canNudge &&
            !imageGateSent &&
            /!\[[^\]]*\]\(https?:\/\//.test(goal) &&
            (counts.get("view_image") ?? 0) === 0 &&
            (counts.get("ocr") ?? 0) === 0
          ) {
            imageGateSent = true;
            this.session.append({
              type: "user.message",
              text:
                "（系统收尾核验，不是用户发言）这是图片题，你还没有用 view_image / ocr 看清图里的细节。" +
                "请先调 view_image（文字多就用 ocr），把图里的关键**实体词**（建筑/机构/地点/文字/人物）写在推理里，" +
                "再用这些词 web_search 核实；不要只凭画面猜。终稿里不要留下「如果…那么…」「仅凭画面」「推测」这类条件句。",
            });
            this.log("[loop] 图片题未用 view_image/ocr 看细节，已要求读图→实体→核实");
            turn -= 1;
            continue;
          }
          // 多线索题闸门：题面是「满足以下条件」「following conditions」这类多条件题，
          // 终稿还没逐条核验 → 打回一次，要求在推理里逐条编号打勾。
          if (canNudge && !clueGateSent && isMultiClueGoal(goal)) {
            clueGateSent = true;
            this.session.append({
              type: "user.message",
              text:
                "（系统收尾核验，不是用户发言）这道题有多条线索/条件。请先在推理里把每个条件**逐条列出来（编号）**，" +
                "每条用原词去搜并标 ✓ / ✗ / ?（附来源），全部对上再交答案；只要有一条没验证，就继续找或换候选。" +
                "最后必须给出一句**明确的答案**（案名/片名/人名），不要只写分析段落。",
            });
            this.log("[loop] 多线索题未逐条核验，已要求先列条件清单");
            turn -= 1;
            continue;
          }
          // 「裸猜」闸门：答案里自己写着「仅凭/推测/未核实/如果…」→ 打回一次，要求再查。
          if (canNudge && !guessGateSent && reply.text.trim().length > 0) {
            if (/(仅凭|仅基于|仅二手|未核实|未核实到|推测|推断|如果.{0,24}(?:则|那么))/.test(reply.text)) {
              guessGateSent = true;
              this.session.append({
                type: "user.message",
                text:
                  "（系统收尾核验，不是用户发言）你的结论里自己写着「仅凭 / 推测 / 未核实 / 如果…」——不要拿猜测当答案。" +
                  "请换 2–3 组关键词（中英文都试）再搜，或打开候选页核实（图片可用 view_image / ocr 再看一遍）。" +
                  "如果确实查不到，就只给最可能的答案本身，不要写猜测过程。",
              });
              this.log("[loop] 答案自认未核实/推测，已要求再查一次");
              turn -= 1;
              continue;
            }
          }
          // 枚举题闸门：题目要「所有 / 全部 / 有哪些」但清单太短 → 打回一次，
          // 要求先列权威全集、逐条打勾再输出（E7 只列了 2 个 NRTI）。
          if (canNudge && !enumerationNudgeSent && !isMultiClueGoal(goal) && isEnumerationGoal(goal) && reply.text.trim().length > 0) {
            if (!tableHoleStats(reply.text) && countListItems(reply.text) < 3) {
              enumerationNudgeSent = true;
              this.session.append({
                type: "user.message",
                text:
                  "（系统收尾核验，不是用户发言）题目要的是「所有 / 全部 / 有哪些」这类枚举结果，你现在的清单只有很少几条。" +
                  "请先在推理中找权威全集（名录/榜单/资格清单），把候选逐条编号列全，再逐条核验题目条件（✓/✗），最后只输出通过条件的。" +
                  "可配合 enumerate_list / crawl_site 翻完整列表。",
              });
              this.log("[loop] 枚举题清单过短，已要求先列候选全集");
              turn -= 1;
              continue;
            }
          }
          // 全量 / 表格题闸门：还没用过 enumerate_list / crawl_site → 打回一次，
          // 要求用列表/批量工具把整张表看完，而不是 web_search/fetch_page 一页页翻。
          if (
            canNudge &&
            !listToolGateSent &&
            needsFullListTools(goal) &&
            (counts.get("enumerate_list") ?? 0) === 0 &&
            (counts.get("crawl_site") ?? 0) === 0
          ) {
            listToolGateSent = true;
            this.session.append({
              type: "user.message",
              text:
                "（系统收尾核验，不是用户发言）这是全量/表格题，但本次你还没用过 enumerate_list 或 crawl_site。" +
                "别只用 web_search / fetch_page 一页页翻：请用 enumerate_list 翻完整列表（自动翻页 + 关键词/日期过滤），" +
                "或 crawl_site 批量爬同站多页，把整张表/整个清单抓全再填；fetch_page 可调大 max_chars 或用 offset 续读。",
            });
            this.log("[loop] 全量/表格题未用 enumerate_list / crawl_site，已要求翻完整列表");
            turn -= 1;
            continue;
          }
          // 冗长闸门：非表格题的答案太长（带筛选过程/推理/依据）→ 打回一次，要求只给答案。
          if (canNudge && !verbosityGateSent && !isTableTaskGoal(goal) && reply.text.trim().length >= 260) {
            verbosityGateSent = true;
            this.session.append({
              type: "user.message",
              text:
                `（系统收尾核验，不是用户发言）你的回答有 ${reply.text.trim().length} 字，太长了。` +
                "题目只要一个结论：请第一行只写答案本身（一个值/一句），删掉筛选过程、推理、依据、说明和复述题目的内容；" +
                "题目要求的多个字段/限定词可以保留。",
            });
            this.log(`[loop] 答案过长（${reply.text.trim().length} 字），已要求只给答案`);
            turn -= 1;
            continue;
          }
          const missing = wanted.filter((kind) => !delivered(kind, reply.text, files));
          if (canNudge && missing.length > 0 && !nudged) {
            nudged = true;
            this.session.append({ type: "user.message", text: deliverableHint(missing) });
            this.log(`[loop] 交付物缺失（${missing.join("/")}），补一轮`);
            turn -= 1; // 这一轮不算数，把机会还给模型
            continue;
          }
          this.session.append({ type: "turn.end", reason: "completed", turns });
          // 第二次仍然零工具：放行，但必须让答案带上「未经检索」的事实标注。
          const finalText =
            this.toolFreeGuard && toolFreeNudgeSent && toolCalls === 0
              ? `${reply.text}\n（未经检索）`
              : reply.text;
          return { text: finalText, turns, toolCalls, reason: "completed", files, links: withLinks(finalText) };
        }

        for (const call of reply.toolCalls) {
          // 用户已中断：后续调用不再执行，但必须逐条补结果，不能留下悬空 tool_call。
          if (signal?.aborted) {
            this.appendCancelledCall(call, "用户中断，尚未执行");
            continue;
          }
          // 检索类工具有调用预算：模型很容易为同一个问题反复换词，把轮数全烧光还产不出结论。
          // 超预算后不再执行，直接把"该收尾了"作为工具结果回灌，逼它用已有信息作答。
          const used = counts.get(call.name) ?? 0;
          const cap = Math.min(this.searchBudget, TOOL_BUDGET_CAP[call.name] ?? this.searchBudget);
          if (SEARCH_TOOLS.has(call.name) && used >= cap) {
            this.session.append({
              type: "tool.result",
              callId: call.id,
              name: call.name,
              ok: false,
              content: `[预算] ${call.name} 已调用 ${used} 次，达到本次任务的检索上限。请用已有信息给出完整回答；如果确实还缺关键信息，明确指出缺什么。`,
            });
            this.log(`[tool] ${call.name} 超出调用预算，已拦截`);
            continue;
          }
          // 工具也不能越过 outOfTime 阈值：到点就取消，给收尾留出时间。
          let toolSignal: AbortSignal | undefined = signal;
          if (this.deadlineAt !== undefined) {
            const msLeft = this.deadlineAt - this.finalReserveMs - Date.now();
            if (msLeft <= 0) {
              this.appendCancelledCall(call, "时间预算用尽，尚未执行");
              continue;
            }
            toolSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(msLeft)]) : AbortSignal.timeout(msLeft);
          }
          let content: string;
          let callOk = true;
          try {
            const outcome = await this.executeTool(withFocus(call, goal), files, toolSignal);
            content = outcome.content;
            callOk = outcome.ok;
            pendingImages = outcome.images ?? [];
          } catch (error) {
            // 工具执行期间逃逸出来的异常（日志回调、会话写入、工具实现本身等）：
            // 必须就地补一条失败 result，否则这条 call 就成了孤儿，
            // 回放时会被严格提供商拒绝，宽松提供商则会让模型虚构工具结果。
            content = this.failCall(call, error);
            callOk = false;
          }
          // 题目指定了过去日期时，提醒模型：当前页面/搜索结果不是那天的值。
          if (targetDate && (call.name === "fetch_page" || call.name === "web_search") && !content.includes("[时效提示]")) {
            content +=
              `\n[时效提示] 本题要求 ${targetDate.iso} 的数据；本次结果是当前页面/搜索结果，` +
              "可能不是该日期的值。请优先找该日期前后的快照或当时报道；拿不到时在结论里写明数据日期。";
          }
          counts.set(call.name, used + 1);
          toolCalls += 1;
          if (SEARCH_TOOLS.has(call.name)) {
            this.searchesUsed += 1;
            dryRetrievals = collectNewUrls(content, seenUrls) > 0 ? 0 : dryRetrievals + 1;
          }
          if (call.name === "web_search") {
            searchesSinceFetch += 1;
            searchesSinceLastFetchAttempt += 1;
            candidates = mergeCandidates(candidates, rankSearchCandidates(content, goal));
          } else if (call.name === "fetch_page" || call.name === "web_fetch") {
            // 只要尝试过抓取就算「抓过」：失败也算，避免抓取失败后还被反复催抓。
            fetchAttempts += 1;
            searchesSinceFetch = 0;
            searchesSinceLastFetchAttempt = 0;
            if (callOk) fetchedOk += 1;
          }
        }

        // view_image 加载的图片：以一条带图片的 user 消息补给模型，下一轮它就能真正看到。
        if (pendingImages.length > 0) {
          this.session.append({
            type: "user.message",
            text: "（系统）这是刚才工具返回的图片（网页里的图表/截图，或你调 view_image 加载的图），请直接读取图中的文字/数值，不要凭标题猜。",
            images: pendingImages,
          });
          this.log(`[loop] 已把 ${pendingImages.length} 张图片交给模型`);
          pendingImages = [];
        }

        // 不变式：本轮写入的每条 tool_call 都必须有对应 result。
        // 热路径只扫本轮新增的事件；异常/取消等终极路径会全量再扫一次。
        this.closePendingCalls("incomplete", "本轮工具调用未全部返回", turnStartIndex);

        // 工具执行期间被中断：本轮的调用结果已经补齐，直接结束，不再进入下一轮模型请求。
        if (signal?.aborted) return cancelled();

        // 连续两轮检索都没有新链接：公开渠道已挖到底，再怎么换源也是白跑。
        // 用一条 user 提示催它收尾，比继续放任它换关键词更快也更省额度。
        // 跑分模式关掉这条：它对「找个数值」的题是有害的，会把模型推向「没找到」。
        if (this.saturationNudge && dryRetrievals >= 2) {
          dryRetrievals = 0;
          this.session.append({
            type: "user.message",
            text: "（系统提示）最近几次检索都没有出现新链接，说明公开渠道基本已经挖到底了。不要再换关键词或换站点，立刻用已经拿到的结果回答：说清找到了什么、没找到什么；地址只给最相关的 2~3 条。",
          });
          this.log("[loop] 检索已饱和，提示收尾");
        }

        // 只搜不抓：给一次明确指令，让它打开 1 个候选页，而不是继续换关键词。
        if (
          !fetchNudgeSent &&
          fetchAttempts === 0 &&
          searchesSinceFetch >= SEARCH_ONLY_HINT_THRESHOLD &&
          candidates.length > 0
        ) {
          fetchNudgeSent = true;
          this.session.append({
            type: "user.message",
            text:
              `（系统提示）你已经连续搜索 ${searchesSinceFetch} 次、一次页面都没打开。` +
              `只挑 1 个高价值候选用 fetch_page 打开核验：\n${pickBestCandidate(candidates)}\n` +
              "不要再新增搜索词；打开后无论内容如何，都基于它作答或收尾；抓取失败即停。",
          });
          this.log("[loop] 连续只搜不抓，已提示打开候选页");
        } else if (
          !convergeSent &&
          fetchedOk === 0 &&
          searchesSinceLastFetchAttempt >= SEARCH_ONLY_CONVERGE_THRESHOLD
        ) {
          convergeSent = true;
          this.session.append({
            type: "user.message",
            text:
              `（系统提示）已经连续搜索 ${searchesSinceLastFetchAttempt} 次、也没有一次成功打开页面。` +
              "停止更换关键词，直接用已有信息收尾。",
          });
          this.log("[loop] 搜索无抓取达到上限，已提示收敛");
        }
      }

      this.log(`[loop] 达到最大轮数 ${this.maxTurns}，停止`);
      // 收尾前再确认一次：进入 finalTurn 之前事件流必须是合法上下文。
      this.closePendingCalls("incomplete", "轮数用尽时仍未返回结果");

      // 轮数全花在调工具上时，模型可能一个字都没留下。补一次「不许用工具」的收尾，
      // 免得用户只看到空白或"模型未给出文字结论"。
      const lastAssistant = this.session.filter("assistant.message").at(-1);
      if (!String(lastAssistant?.text ?? "").trim()) {
        const forced = await this.finalTurn(
          goal,
          "（系统提示）轮数已用尽，不要再用工具。立即根据上面已经拿到的结果直接回答用户：把结论讲清楚；链接只挑最相关的 2~3 条给出，不要全部罗列。",
          signal,
        );
        if (forced) lastText = forced;
      }

      // 收尾期间也可能被取消；只有真正跑完才落 max-turns，避免一个回合出现两个 turn.end。
      if (signal?.aborted) return cancelled();
      this.session.append({ type: "turn.end", reason: "max-turns", turns });
      return { text: lastText, turns, toolCalls, reason: "max-turns", files, links: withLinks(lastText) };
    } catch (error) {
      if (signal?.aborted) return cancelled();
      const detail = error instanceof Error ? error.message : String(error);
      // 关键：进入收尾之前先把悬空调用补齐。
      // finalTurn 会立刻把事件流投影成请求，若还留着「有 call 无 result」，
      // 严格提供商直接 400，连兜底答案都拿不到。
      this.closePendingCalls("error", detail);
      this.safeLog(`[loop] 模型调用失败：${detail}`);
      // 网络抖动、代理/证书抖动不该让整道题作废：再要一次「只用已有信息作答」的收尾，
      // 能答多少答多少。跑分时这一条直接决定「交卷」还是「空白」。
      const forced = await this.finalTurn(
        goal,
        "（系统提示）刚才的调用出错了，不要再用任何工具。立即根据上面已经拿到的全部结果给出最终结论；信息不完整也要给出最可能的结论，不要只说无法确定。",
        signal,
      );
      if (forced) lastText = forced;
      if (signal?.aborted) return cancelled();
      this.session.append({
        type: "turn.end",
        reason: forced ? "completed" : "error",
        turns,
        detail,
      });
      return {
        text: lastText,
        turns,
        toolCalls,
        reason: forced ? "completed" : "error",
        files,
        links: withLinks(lastText),
      };
    }
  }

  /** 时间是否已经不足以再跑一轮「带工具」的循环。 */
  private outOfTime(): boolean {
    if (this.deadlineAt === undefined) return false;
    return Date.now() >= this.deadlineAt - this.finalReserveMs;
  }

  /** 只要还没到 outOfTime（deadlineAt − finalReserveMs）就允许打回；门槛已撤销（0）。 */
  private enoughTimeForNudge(): boolean {
    if (this.deadlineAt === undefined) return true;
    return this.deadlineAt - this.finalReserveMs - Date.now() >= NUDGE_MIN_REMAINING_MS;
  }

  private finalInstruction(): string {
    const left =
      this.deadlineAt === undefined ? "" : `（剩余约 ${Math.max(0, Math.round((this.deadlineAt - Date.now()) / 1000))} 秒）`;
    return [
      `时间到${left}，不要再调用任何工具。`,
      "立刻根据上面已经拿到的全部信息直接给出最终结论：第一行就是结论本身，后面最多两句补充；",
      "信息不全也要给出最可能的结论，不要只用「无法确定」结束。",
    ].join("");
  }

  /**
   * 补一次「不许用工具」的收尾请求。
   * 轮数用尽和墙钟到期走同一条路径，避免两套收尾逻辑给出两种格式的答案。
   */
  private async finalTurn(goal: string, instruction: string, signal?: AbortSignal): Promise<string | undefined> {
    try {
      this.log("[loop] 补一轮收尾");
      const prepared = this.prepare(goal);
      const final = await this.provider.chat(
        {
          messages: [...prepared.messages, { role: "user", content: instruction }],
          tools: [],
        },
        signal,
      );
      if (final.reasoning) this.log(`[reasoning] ${final.reasoning}`);
      if (final.text.trim()) {
        this.session.append({ type: "assistant.message", text: final.text, toolCalls: [] });
        return final.text;
      }
    } catch (error) {
      if (signal?.aborted) return undefined;
      this.log(`[loop] 收尾失败：${error instanceof Error ? error.message : String(error)}`);
    }
    return undefined;
  }

  /** 投影 + 预算检查；真的丢了消息才写一条 context.compacted，避免事件流被噪声塞满。 */
  private prepare(anchorText: string): ReturnType<typeof prepareContext> {
    const tools = this.visibleSchemas();
    const systemPrompt = this.buildPrompt({
      workspace: this.workspace,
      tools,
      maxTurns: this.maxTurns,
      model: this.provider.name,
      searchesUsed: this.searchesUsed,
      ...(this.deadlineAt !== undefined ? { deadlineAt: this.deadlineAt } : {}),
    });

    const prepared = prepareContext(this.session.all, { systemPrompt, ...this.contextOptions, anchorText });

    if (prepared.droppedMessages > 0) {
      // 压缩把工具结果丢出上下文后，「同参重读」就不再是原地打转——是合理的补读。
      // 只遗忘结果确实不在上下文里的签名；结果还在的照旧受熔断约束。
      const presentToolCalls = new Set(
        prepared.messages
          .filter((message) => message.role === "tool" && message.tool_call_id)
          .map((message) => message.tool_call_id as string),
      );
      const forgotten = this.guard.forgetDropped(presentToolCalls);
      if (forgotten > 0) {
        this.log(`[loop] 压缩丢弃了 ${forgotten} 个工具结果，已解除对应的重复调用判定`);
      }
      this.session.append({
        type: "context.compacted",
        dropped: prepared.droppedMessages,
        note: `折叠 ${prepared.foldedMessages} 条工具结果，丢弃 ${prepared.droppedMessages} 条最老消息`,
      });
      this.log(`[context] 压缩：丢弃 ${prepared.droppedMessages} 条历史消息`);
    }

    return prepared;
  }

  private repairIfNeeded(): void {
    const drafts = buildRepairDrafts(this.session.all);
    for (const draft of drafts) {
      this.session.append(draft);
      this.log(`[repair] 补齐悬空工具调用 ${draft.callId}（${draft.name}）`);
    }
  }

  /** 当前对模型可见的工具 schema（渐进式披露：已启用的工具 + load_tools 元工具）。 */
  private visibleSchemas(): ToolSchema[] {
    if (!this.progressiveTools || !this.exposedTools) return this.registry.schemas();
    const exposed = this.exposedTools;
    const schemas = this.registry.schemas().filter((schema) => exposed.has(schema.name));
    return [...schemas, LOAD_TOOLS_SCHEMA];
  }

  /** 渐进式披露：load_tools 只改变可见工具集合，不执行外部动作。 */
  private handleLoadTools(call: ToolCall): { content: string; ok: boolean } {
    const startedAt = Date.now();
    let names: string[] = [];
    try {
      const parsed = JSON.parse(call.arguments || "{}") as { names?: unknown };
      if (Array.isArray(parsed.names)) names = parsed.names.filter((n): n is string => typeof n === "string");
    } catch {
      // 参数不合法按「列出」处理
    }
    const all = this.registry.schemas();
    const exposed = this.exposedTools ?? new Set<string>();

    if (names.length === 0) {
      const lines = all.map(
        (schema) => `- ${schema.name}${exposed.has(schema.name) ? "（已启用）" : ""}：${schema.description}`,
      );
      const content = `可启用的工具（调用 load_tools 并传 names 启用）：\n${lines.join("\n")}`;
      this.session.append({
        type: "tool.result",
        callId: call.id,
        name: call.name,
        ok: true,
        content,
        origin: "tool",
        durationMs: Date.now() - startedAt,
      });
      this.log(`[tool] load_tools 列出 ${all.length} 个工具`);
      return { content, ok: true };
    }

    const known = new Set(all.map((schema) => schema.name));
    const enabled: string[] = [];
    const unknown: string[] = [];
    for (const name of names) {
      if (!known.has(name)) {
        unknown.push(name);
        continue;
      }
      exposed.add(name);
      enabled.push(name);
    }
    const details = all
      .filter((schema) => enabled.includes(schema.name))
      .map((schema) => `- ${schema.name}：${schema.description}`)
      .join("\n");
    const content =
      `已启用：${enabled.join("、") || "（无）"}` +
      (unknown.length > 0 ? `；未找到：${unknown.join("、")}` : "") +
      (details ? `\n${details}` : "") +
      "\n这些工具从下一轮起可以直接调用。";
    this.session.append({
      type: "tool.result",
      callId: call.id,
      name: call.name,
      ok: enabled.length > 0,
      content,
      origin: "tool",
      durationMs: Date.now() - startedAt,
    });
    this.log(`[tool] load_tools 启用 ${enabled.join(",") || "(无)"}`);
    return { content, ok: enabled.length > 0 };
  }

  private async executeTool(
    call: ToolCall,
    files: WrittenFile[],
    signal?: AbortSignal,
  ): Promise<{ content: string; ok: boolean; images?: string[] }> {
    const startedAt = Date.now();
    if (this.guard.observe(call)) {
      // 拦截文案必须可操作：告诉它是第几次、为什么可能合理、以及不要靠换路径写法绕。
      // 与 forgetDropped 的语义保持一致——「压缩后首次会放行」这句是有代码保证的。
      const times = this.guard.countOf(call);
      const content =
        `[loop-guard] ${call.name} 已用相同参数调用 ${times} 次，本次跳过。` +
        "如果这些结果因上下文压缩已不在上下文里，这是合理的重读（压缩后首次会放行）；" +
        "若再次被拦，说明确实在原地打转。" +
        "请不要再换路径写法（./、尾斜杠、改 max_chars）绕开拦截——那只会消耗轮次。" +
        "拿不到原文时，基于已有信息给出结论，并明确说明缺哪些文件。";
      this.session.append({
        type: "tool.result",
        callId: call.id,
        name: call.name,
        ok: false,
        content,
        origin: "tool",
        durationMs: 0,
      });
      this.log(`[tool] ${call.name} 同参第 ${times} 次调用，已拦截`);
      return { content, ok: false };
    }

    this.log(`[tool] → ${call.name} ${summarizeArgs(call.name, call.arguments)}`);
    if (this.progressiveTools && call.name === LOAD_TOOLS_NAME) {
      return this.handleLoadTools(call);
    }
    const result = await this.registry.execute(call.name, call.arguments, {
      workspace: this.workspace,
      sessionId: this.session.id,
      signal,
    });

    // 同一个站点连续失败就不要再来回换路径了：在失败结果里直接给出指令。
    // 只加在失败结果上，成功一次即清零；hint 是给模型看的，不该进最终结论。
    const host = hostOfCall(call);
    if (host) {
      if (result.ok) {
        this.hostFailures.delete(host);
      } else {
        const failures = (this.hostFailures.get(host) ?? 0) + 1;
        this.hostFailures.set(host, failures);
        if (failures >= HOST_FAILURE_HINT_THRESHOLD) {
          result.content +=
            `\n[hint] ${host} 已连续失败 ${failures} 次：停止在该站点换路径/换参数重试，` +
            "改用其他来源，或直接用已有信息收尾。";
          this.log(`[tool] ${host} 连续失败 ${failures} 次，已提示换源`);
        }
      }
    }

    // 写文件成功就把可直接点击的链接记下来，最后由 CLI 兜底展示
    if (call.name === "write_file" && result.ok) {
      const url = String(result.meta?.url ?? "");
      if (url) files.push({ path: String(result.meta?.path ?? ""), url });
    }

    this.session.append({
      type: "tool.result",
      callId: call.id,
      name: call.name,
      ok: result.ok,
      content: result.content,
      origin: "tool",
      durationMs: Date.now() - startedAt,
    });
    this.log(`[tool] ← ${call.name} ${result.ok ? "ok" : "failed"} ${result.content.length} 字符`);
    const metaImages = Array.isArray(result.meta?.images)
      ? (result.meta.images as unknown[]).filter((item): item is string => typeof item === "string")
      : [];
    return {
      content: result.content,
      ok: result.ok,
      ...(metaImages.length > 0 ? { images: metaImages } : {}),
    };
  }

  /** 中断后不再执行剩余调用，但必须补一条 tool.result，保证 callId 成对闭合。 */
  private appendCancelledCall(call: ToolCall, detail: string): void {
    if (this.hasResult(call.id)) return;
    const content = `[cancelled] 工具 ${call.name} 已取消：${detail}。不要依赖它的结果。`;
    try {
      this.session.append({ type: "tool.result", callId: call.id, name: call.name, ok: false, content });
    } catch (error) {
      this.safeLog(`[tool] 记录取消结果失败：${describeError(error)}`);
    }
    this.safeLog(`[tool] ${call.name} 已取消（${detail}）`);
  }

  /**
   * 统一兜底：把「已写入 tool_call 但没有 result」的调用一次性补齐成**失败**结果。
   *
   * 为什么放在这一层：call 的写入点在 run() 里，任何执行期异常、取消、超时都可能
   * 让后面的 result 写不进去。与其在图里每个分支各写一遍，不如在边界收口一次。
   *
   * 扫描范围：`fromIndex` 用于热路径（每轮工具循环结束）只扫本轮新增的事件——
   * 悬空调用只可能来自本轮的 assistant.message，历史轮次在各自边界与每轮开头的
   * repairIfNeeded 已经收敛过。终极路径（异常/取消/轮数用尽）传 0 全量扫一次，
   * 保证「跑完这一轮，事件流里不残留任何孤儿」。
   *
   * 幂等性：draft 每次都从**当前**事件流重算（repair.ts 的 findDanglingToolCalls），
   * 已经补过的调用不再出现在 draft 里，所以重复调用不会写出第二个 result。
   */
  private closePendingCalls(
    label: "cancelled" | "error" | "incomplete",
    reason: string,
    fromIndex = 0,
  ): void {
    const events = fromIndex > 0 ? this.session.all.slice(fromIndex) : this.session.all;
    const drafts = buildRepairDrafts(events);
    if (drafts.length === 0) return;

    const time = new Date().toISOString();
    for (const draft of drafts) {
      // 双保险：draft 是重算出来的，但写之前再确认一次，避免并发/重复调用写出第二条
      if (this.hasResult(draft.callId)) continue;
      try {
        this.session.append({
          type: "tool.result",
          callId: draft.callId,
          name: draft.name,
          ok: false,
          content:
            `[${label}] 工具 ${draft.name} 未产生结果：${reason}` +
            `（call_id=${draft.callId}，time=${time}）。该调用按失败处理，不要依赖它的结果。`,
        });
      } catch (error) {
        // 连事件都写不进去（磁盘只读/配额满）就只剩日志可留，不能让兜底本身把循环掀翻
        this.safeLog(`[${label}] 补齐 ${draft.callId}（${draft.name}）失败：${describeError(error)}`);
        continue;
      }
      this.safeLog(`[${label}] 补齐悬空工具结果 ${draft.callId}（${draft.name}）`);
    }
  }

  /** 单次调用级兜底：把执行期异常转成一条失败 result 并返回给模型。 */
  private failCall(call: ToolCall, error: unknown): string {
    const detail = describeError(error);
    const content =
      `[tool-error] 工具 ${call.name} 执行异常：${detail}` +
      `（call_id=${call.id}，time=${new Date().toISOString()}）。该调用按失败处理，可以换一种做法重试。`;
    if (!this.hasResult(call.id)) {
      try {
        this.session.append({ type: "tool.result", callId: call.id, name: call.name, ok: false, content });
      } catch (appendError) {
        this.safeLog(`[tool] 记录失败结果时出错：${describeError(appendError)}`);
      }
    }
    this.safeLog(`[tool] ← ${call.name} failed（执行异常）`);
    return content;
  }

  /** 该 callId 是否已经有 tool.result。用于失败兜底的幂等判断。 */
  private hasResult(callId: string): boolean {
    return this.session.filter("tool.result").some((event) => event.callId === callId);
  }

  /** 日志回调由外部注入，它抛错不能影响事件流完整性。 */
  private safeLog(line: string): void {
    try {
      this.log(line);
    } catch {
      // 日志是辅助信息，事件流才是事实：吞掉异常，但要计数，不能完全静默
      this.droppedLogs += 1;
    }
  }

  /**
   * 被吞掉的日志回调异常次数。
   * 观测用：兜底行为不变，但调用方（测试、CLI、跑分入口）可以据此判断
   * 「界面回调在抛错」而不是「工具真的全失败」。
   */
  get droppedLogCount(): number {
    return this.droppedLogs;
  }
}

/** 把任意抛出物整理成「类型 + 消息」，写进 result 供排查与关联。 */
function describeError(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`;
  if (typeof error === "string") return error;
  try {
    return JSON.stringify(error) ?? String(error);
  } catch {
    return String(error);
  }
}

/**
 * 统计这次结果里有多少条「没见过」的链接，并记进 seen。
 *
 * 用途：判断检索是不是已经挖到底。模型搜不到东西时的本能反应是换关键词、换站点、
 * 再抓一遍，十几次下来几十秒就没了，结论却一个字没多。只要连续几轮都没新链接，
 * 就说明公开渠道确实没有更多了，该收尾。
 */
export function collectNewUrls(content: string, seen: Set<string>): number {
  const urls = content.match(/https?:\/\/[^\s"'<>）)】\]]+/g) ?? [];
  let fresh = 0;
  for (const raw of urls) {
    // 去掉 query/hash 再去重：同一个文件带不同水印参数不该算两条
    const key = raw.replace(/[?#].*$/, "").replace(/\/$/, "").toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    fresh += 1;
  }
  return fresh;
}

/**
 * 是否是「放弃性」答复：这类文字里没有一个可判分的值，交上去等于主动弃题。
 * 只在跑分模式（rejectGiveUp）下用于拦截，交互模式不影响——那时说「没找到」是诚实。
 */
export function isGiveUpAnswer(text: string): boolean {
  const flat = String(text ?? "").replace(/\s+/g, "");
  if (flat.length === 0) return true;
  return /(没找到|未找到|无法给出|无法确定|无法确认|无法核实|无法判断|不能确定|信息不足|证据不足|不愿编造|抱歉|无法提供)/.test(flat);
}

function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

/**
 * 用户这次到底要"交付"什么。
 * 只在这一层做一次判断，后续的补轮、兜底都复用，不针对具体场景写特例。
 */
export type Deliverable = "file" | "image" | "link";

export function detectDeliverables(goal: string): Deliverable[] {
  const wanted: Deliverable[] = [];
  if (
    /(保存|写入|存成|存为|导出|落盘|整理成(?:一份)?(?:文件|文档|笔记|报告|清单)|生成(?:一份)?(?:文件|文档|笔记|报告)|(?:能|可以)直接(?:打开|点开)的?文件|save\s+(?:it\s+)?(?:to|as)|write\s+(?:it\s+)?to)/i.test(
      goal,
    )
  ) {
    wanted.push("file");
  }
  if (/(图片链接|图链|表情包|gif|动图|壁纸|原图|头像)/i.test(goal)) {
    wanted.push("image");
  }
  if (/(链接|地址|网址|原视频|原片|原版|出处|哪儿看|在哪看|哪里看|怎么找|入口|\blink\b|\burl\b)/i.test(goal)) {
    wanted.push("link");
  }
  return wanted;
}

/** 这项交付物在最终回答里是否已经兑现。 */
export function delivered(kind: Deliverable, text: string, files: WrittenFile[]): boolean {
  if (kind === "file") return files.length > 0;
  if (kind === "image") {
    return (text.match(/https?:\/\/[^\s)"']+/g) ?? []).some(looksLikeImageUrl);
  }
  return hasUrl(text);
}

/**
 * 判断一个 URL 是否像图片直链。
 * 除了 .jpg/.png/.gif 后缀，还要认百度/微博/知乎/公众号等常见图片 CDN 地址——
 * 百度图片的 middleURL 就没有扩展名（img2.baidu.com/it/u=...&fm=253）。
 */
export function looksLikeImageUrl(raw: string): boolean {
  const url = raw.replace(/[)\]）】。，,;；!！?？"'<>]+$/g, "");
  if (!/^https?:\/\//i.test(url)) return false;
  if (/\.(?:gif|png|jpe?g|webp|bmp|avif)(?:[?#@!]|$)/i.test(url)) return true;
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    if (/^img\d*\.baidu\.com$/i.test(host) && /\/it\/u=/.test(parsed.pathname)) return true;
    if (host === "img.jiemian.com" || /^img\d*\.jiemian\.com$/i.test(host)) return true;
    if (/(?:^|\.)(?:sinaimg\.cn|zhimg\.com|qpic\.cn|alicdn\.com|gtimg\.cn|byteimg\.com|douyinpic\.com|xhscdn\.com|toutiaoimg\.com|pstatp\.com)$/.test(host)) {
      return true;
    }
    if (/[?&](?:format|fm|f)=(?:gif|png|jpe?g|webp)/i.test(parsed.search)) return true;
  } catch {
    // 非法 URL 直接当普通文本
  }
  return false;
}

function hasUrl(text: string): boolean {
  return /https?:\/\/[^\s)"]+/i.test(text);
}

/** 把缺的交付物翻译成一句可执行指令，补轮时塞给模型。 */
function deliverableHint(missing: Deliverable[]): string {
  const todo: string[] = [];
  if (missing.includes("file")) {
    todo.push("调用 write_file 把内容写成文件，再用返回的 file:// 链接回复，不要只说「已保存」");
  }
  if (missing.includes("image")) {
    todo.push(
      "先用 image_search；如果结果不相关，用 web_search 找到最初发布/转载这张图的文章，再用 fetch_page 打开原文提取图片直链。最终只给真实图片直链；找不到就直说没找到，禁止用抖音/小红书/B站首页或搜索页代替",
    );
  }
  if (missing.includes("link")) {
    if (missing.includes("image")) {
      todo.push("图片链接必须是可直接打开的图片直链，不要另给平台搜索页");
    } else {
      todo.push(
        "给出能点开的地址：有直链就给最相关的 2~3 条；一条都没有才给该平台的搜索页（形如 `https://<平台域名>/search?keyword=<关键词>`）",
      );
    }
  }
  return `（系统提示）用户要的是可以直接用的交付物，你现在只给了说明，还缺：${todo.join("；")}。这一轮补齐，不要再用文字代替。`;
}

/** 从目标里剥掉指令词，留下能直接拿去搜的关键词。 */
export function extractKeywords(goal: string): string {
  const cleaned = goal
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/(请|麻烦|帮我|帮忙|给我|替我|我要|想要|能不能|搜一下|搜索|找一下|找找|查一下|查询|发我|发个|提供|输出|告诉我)/g, " ")
    .replace(/(原版|原视频|原片|原始视频|视频|链接|地址|网址|出处|来源|入口|哪里|哪儿|在哪|怎么找|怎么|如何)/g, " ")
    .replace(/[，,。.、；;：:！!？?（）()「」“”"']/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return (cleaned || goal).slice(0, 60);
}

/**
 * 拿不到直链时的可点入口。
 * 只给两个最常用的平台：兜底是「帮你找到」而不是「给你一堆链接」，多了反而变成噪声。
 */
export function buildSearchLinks(goal: string): SuggestedLink[] {
  const q = encodeURIComponent(extractKeywords(goal));
  return [
    { label: "B 站搜索", url: `https://search.bilibili.com/all?keyword=${q}` },
    { label: "抖音搜索", url: `https://www.douyin.com/search/${q}` },
  ];
}

/** 同一站点连续失败到第几次，开始在结果里提示换源。 */
const HOST_FAILURE_HINT_THRESHOLD = 2;
/** reasoning 落盘上限：只作审计证据，避免把 session 撑大。 */
const REASONING_MAX_CHARS = 2_000;
/** 连续搜索多少次仍没打开页面，就提示去抓 1 个候选。 */
const SEARCH_ONLY_HINT_THRESHOLD = 3;
/** 连续搜索多少次仍没打开页面，就要求收敛收尾。 */
const SEARCH_ONLY_CONVERGE_THRESHOLD = 5;
/** 候选池上限：避免长会话里 hint 文本无限膨胀。 */
const CANDIDATE_LIMIT = 10;

/** 百科、字典、问答、聚合站：候选抓取时不值得打开。 */
const CANDIDATE_BLOCKLIST = [
  "baike.baidu.com",
  "wapbaike.baidu.com",
  "zhidao.baidu.com",
  "wikipedia.org",
  "wiktionary.org",
  "zdic.net",
  "sogou.com",
  "so.com",
  "hanyuguoxue.com",
  "hgcha.com",
];

function isBlockedCandidateHost(host: string): boolean {
  if (host.includes("dict.")) return true;
  return CANDIDATE_BLOCKLIST.some((blocked) => host === blocked || host.endsWith(`.${blocked}`));
}

function withFocus(call: ToolCall, goal: string): ToolCall {
  if (call.name !== "fetch_page") return call;
  let args: Record<string, unknown>;
  try {
    const parsed = JSON.parse(call.arguments) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return call;
    args = parsed as Record<string, unknown>;
  } catch {
    return call;
  }
  if (args.focus !== undefined) return call;
  const keywords = extractGoalKeywords(goal);
  if (keywords.length === 0) return call;
  return { ...call, arguments: JSON.stringify({ ...args, focus: keywords.slice(0, 6) }) };
}

/** 从题面抽取关键词：引号原话、≥4 字中文串、≥4 字符英文词。 */
export function extractGoalKeywords(goal: string): string[] {
  const keywords = new Set<string>();
  for (const match of goal.matchAll(/[「『"“]([^」』"”]{2,40})[」』"”]/g)) {
    const text = match[1]?.trim();
    if (text) keywords.add(text);
  }
  for (const match of goal.matchAll(/[\u4e00-\u9fa5]{4,}/g)) keywords.add(match[0]);
  for (const match of goal.matchAll(/[A-Za-z][A-Za-z0-9._-]{3,}/g)) keywords.add(match[0].toLowerCase());
  return [...keywords];
}

/**
 * 从 web_search 的输出里挑出值得打开的候选页。
 *
 * 通用规则，不针对任何题目：先排除百科/字典/问答/聚合页，再按
 * 「正文页 > 含题面关键词 > 根路径」打分，避免模型只读摘要就下结论。
 */
export interface ScoredCandidate {
  url: string;
  /** 来源等级 + 关键词 + 路径形态的综合分。 */
  score: number;
  /** 在搜索结果里的首次出现位置，用于同分排序。 */
  firstSeen: number;
}

export function rankSearchCandidates(content: string, goal: string, limit = 3): ScoredCandidate[] {
  const keywords = extractGoalKeywords(goal).map((keyword) => keyword.toLowerCase());
  const lines = content.split("\n");
  const scored: { url: string; score: number; order: number }[] = [];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (!line.startsWith("URL: ")) continue;
    const url = line.slice(5).trim();
    if (!/^https?:\/\//i.test(url)) continue;

    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      continue;
    }
    if (isBlockedCandidateHost(parsed.hostname.toLowerCase())) continue;
    if (/^\/(search|s|tag|list|so)\b/i.test(parsed.pathname)) continue;

    const title = lines[i - 1] ?? "";
    const snippet = lines[i + 2] ?? "";
    const haystack = `${title}\n${snippet}`.toLowerCase();

    let score = 0;
    // 来源等级优先于关键词命中：官方 10 > 媒体含关键词 6 > 其他含关键词 2
    const tier = classifySource(url);
    if (tier === "[官方]") score += 10;
    else if (tier === "[媒体]") score += 4;
    if (keywords.some((keyword) => keyword && haystack.includes(keyword))) score += 2;
    if (/\/(article|news|p|video|status|post)\//i.test(parsed.pathname) || /\.html?$/i.test(parsed.pathname)) {
      score += 1;
    }
    if (parsed.pathname === "/" || parsed.pathname === "") score -= 1;

    scored.push({ url, score, order: i });
  }

  return scored
    .sort((a, b) => b.score - a.score || a.order - b.order)
    .slice(0, limit)
    .map((item) => ({ url: item.url, score: item.score, firstSeen: item.order }));
}

/** 合并候选池：同一 URL 保留最高分，按分数降序（同分按首次出现），封顶。 */
export function mergeCandidates(
  existing: readonly ScoredCandidate[],
  found: readonly ScoredCandidate[],
  limit = CANDIDATE_LIMIT,
): ScoredCandidate[] {
  const byUrl = new Map<string, ScoredCandidate>();
  for (const candidate of [...existing, ...found]) {
    const prev = byUrl.get(candidate.url);
    if (!prev) {
      byUrl.set(candidate.url, { ...candidate });
      continue;
    }
    byUrl.set(candidate.url, {
      url: candidate.url,
      score: Math.max(prev.score, candidate.score),
      firstSeen: Math.min(prev.firstSeen, candidate.firstSeen),
    });
  }
  return [...byUrl.values()]
    .sort((a, b) => b.score - a.score || a.firstSeen - b.firstSeen)
    .slice(0, limit);
}

/** 候选池里分数最高的那条（池已按分数排序，取首条即可）。 */
export function pickBestCandidate(pool: readonly ScoredCandidate[]): string {
  return pool[0]?.url ?? "";
}

/** 实体位置的前缀词：这些词后面跟的通常是具体专名。 */
const ENTITY_PREFIX = /(?:在|毕业于|就读于|来自|位于|就职于|任职于)/;
/** 结论里出现 URL 时，拉丁词会被拆出一堆无意义片段，这些要跳过。 */
const LATIN_NOISE = new Set([
  "http", "https", "www", "html", "com", "org", "cn", "net",
  // 英文普通词 / 格式词不能当专名（期末考里 markdown、region、paragraph… 被误报过）
  "markdown", "table", "column", "row", "paragraph", "region", "official", "floors", "floor",
  "both", "among", "asian", "the", "and", "for", "with", "from", "this", "that", "these", "those",
  "was", "were", "are", "not", "but", "all", "any", "can", "had", "has", "have", "its", "our",
  "your", "they", "them", "their", "then", "than", "there", "here", "also", "more", "most", "such",
  "other", "some", "into", "over", "under", "about", "after", "before", "between", "during",
  "while", "when", "where", "what", "which", "who", "why", "how", "using", "used", "based",
  // 回放里被误报的普通英文词（句首大写 / 引号里的普通短语）
  "now", "showing", "shown", "shows", "according", "including", "following", "corresponding",
  "resulting", "compared", "note", "notes", "answer", "result", "last", "next", "first", "second",
]);
/**
 * 学位、来源、元信息类通用词：不是专名，不能拿去证据里核验。
 * 误把它们当专名会把模型从正确方向推开（Q5 的「（学士）」就是这样被误伤的）。
 */
const ENTITY_STOPWORDS = new Set([
  "学士", "本科", "硕士", "博士", "研究生", "大学", "学院", "毕业", "学历", "学位",
  "来源", "二手", "未核实", "出国", "留学",
  "仅二手", "未见一手", "确认", "据", "报道", "新闻", "视频", "博主", "资料",
  "百科", "信息", "简介", "毕业证", "学位证", "英文", "中文",
  "截至", "截止", "目前", "当时", "其中", "以及", "根据", "同时", "此外", "另外", "以上", "以下",
  // 学历/身份类通用描述：它们是"状态"不是"专名"，出现在结论里不等于编造
  "在读", "在读本科生", "读本科生", "本科生", "大专生", "高中生", "初中生", "大学生", "学生",
  "大一", "大二", "大三", "大四", "大一学生", "大二学生", "大三学生", "大四学生",
  "本科在读", "研究生在读", "读大学", "读研", "高材生", "留美", "海归",
]);

/** 纯单位词（千美元/万元…）不是专名。 */
const UNIT_ONLY = /^(?:千|万|百万|亿)?(?:美元|港元|人民币|欧元|英镑|日元|元)$/u;

/** 实体位置捕获后先剥掉这些前缀，否则「在读本科生」会被当成专名。 */
const ENTITY_PREFIX_STRIP = /^(?:在读|就读于|读|于)/u;

/** 括号里常混着解释性短语（「已核对新闻稿原文」「上市开支」），这些不是专名。 */
const META_PHRASE = /核对|原文|新闻|来源|说明|依据|报道|确认|认为|表示|开支|简介|资料|信息|统计|口径|备注|参见|链接|毕业|学历|学位|仅|未见/;

/** 括号/引号里的内容按分隔符切开后再逐个判定，避免把「学士」这类词当成专名。 */
function splitEntityPieces(inner: string): string[] {
  return inner
    .split(/[；;，,、/|·\s]+/u)
    .map((piece) => piece.replace(/^[^\u4e00-\u9fa5A-Za-z0-9]+|[^\u4e00-\u9fa5A-Za-z0-9]+$/gu, "").trim())
    .filter((piece) => piece.length > 0);
}

/**
 * 中文普通短语（不是专名）：回放里「在核对条件后」被当过专名。
 * 以「后/前/时/中/里/内/外」结尾或含「条件/核对/过程/说明/依据/结果」的，不当实体。
 */
const CN_NON_ENTITY_PHRASE = /(?:后|前|时|中|里|内|外)$|核对|条件|过程|说明|依据|结果|情况|方面|答案|结论|时候/u;

/**
 * 从最终结论里抽「像专名」的词。
 *
 * 刻意只认三种位置，宁可漏也不误伤：
 *   1) 实体位置（在/毕业于/来自/位于…之后的 2–6 字中文）
 *   2) 引号或括号里的中文名词（先按分隔符切开，再逐词过滤停用词）
 *   3) ≥3 字符的拉丁词/缩写
 * 这样「列入年份」「万美元」「学士」这类通用词不会被当成专名。
 */
export function extractAnswerEntities(answer: string): string[] {
  const found = new Set<string>();
  for (const match of answer.matchAll(/(?:在|毕业于|就读于|来自|位于|就职于|任职于)([\u4e00-\u9fa5]{2,6})/g)) {
    const token = match[1]!
      .replace(ENTITY_PREFIX_STRIP, "")
      .replace(/(?:读大学|读研|读书|工作|毕业|学习|生活)$/u, "");
    if (token.length >= 2 && !ENTITY_STOPWORDS.has(token) && !CN_NON_ENTITY_PHRASE.test(token)) found.add(token);
  }
  for (const match of answer.matchAll(/[「『（(]([^」』）)]{2,40})[」』）)]/g)) {
    for (const token of splitEntityPieces(match[1]!)) {
      if (ENTITY_STOPWORDS.has(token)) continue;
      if (META_PHRASE.test(token)) continue;
      if (UNIT_ONLY.test(token)) continue;
      if (/^[\u4e00-\u9fa5]{2,6}$/u.test(token)) found.add(token);
    }
  }
  for (const match of answer.matchAll(/\b[A-Za-z][A-Za-z0-9.-]{2,}\b/g)) {
    const token = match[0];
    // 全小写普通英文词（markdown/region/paragraph/floors…）不当专名；
    // 带大写或数字的才算（UIUC、GPT-4、Jiang…）
    if (/^[a-z][a-z-]+$/.test(token)) continue;
    if (!LATIN_NOISE.has(token.toLowerCase())) found.add(token);
  }
  return [...found];
}

/** 中文译名旁边如有拉丁别名、且该别名被证据支持（如 拉米夫定 ↔ Lamivudine），就不算凭空出现。 */
function supportedByLatinAlias(token: string, answer: string, evidence: string): boolean {
  if (!/[\u4e00-\u9fa5]/.test(token)) return false;
  const idx = answer.indexOf(token);
  if (idx < 0) return false;
  const around = answer.slice(Math.max(0, idx - 30), idx + token.length + 40);
  const lower = evidence.toLowerCase();
  for (const match of around.matchAll(/[A-Za-z][A-Za-z0-9.-]{2,}/g)) {
    const latin = match[0];
    if (LATIN_NOISE.has(latin.toLowerCase())) continue;
    if (lower.includes(latin.toLowerCase())) return true;
  }
  return false;
}

/** 结论里出现过、但本次 run 的工具结果里一次都没出现的专名。 */
export function findUnsupportedEntities(answer: string, evidence: string): string[] {
  const lower = evidence.toLowerCase();
  return extractAnswerEntities(answer).filter((token) => {
    if (evidence.includes(token)) return false;
    // 拉丁词大小写不敏感（Time / time 是同一个词）
    if (/[A-Za-z]/.test(token) && lower.includes(token.toLowerCase())) return false;
    // 中文译名可由被证据支持的拉丁别名担保（Lamivudine（拉米夫定））
    if (supportedByLatinAlias(token, answer, evidence)) return false;
    return true;
  });
}

/** 从文本里解析日期（年-月-日 / 年/月/日 / 年月）；只有年月时取当月最后一天。 */
export function parseDateIn(text: string): { time: number; iso: string } | undefined {
  const full = /(\d{4})\s*[-年/.]\s*(\d{1,2})\s*[-月/.]\s*(\d{1,2})\s*日?/.exec(text);
  if (full) {
    const [, y, m, d] = full;
    const time = Date.UTC(Number(y), Number(m) - 1, Number(d));
    if (Number.isFinite(time)) {
      return { time, iso: `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}` };
    }
  }
  const monthOnly = /(\d{4})\s*[-年/.]\s*(\d{1,2})\s*月/.exec(text);
  if (monthOnly) {
    const [, y, m] = monthOnly;
    const last = new Date(Date.UTC(Number(y), Number(m), 0)).getUTCDate();
    return {
      time: Date.UTC(Number(y), Number(m) - 1, last),
      iso: `${y}-${String(m).padStart(2, "0")}-${String(last).padStart(2, "0")}`,
    };
  }
  return undefined;
}

/** 只认「带数据标记」的日期：紧跟 截至/截止/数据/快照/统计，避免把发布日期当数据日期。 */
export function parseDataDate(answer: string): { time: number; iso: string } | undefined {
  const re = /(?:截至|截止|数据|快照|统计)[^。\n]{0,8}?(\d{4})\s*[-年/.]\s*(\d{1,2})\s*[-月/.]\s*(\d{1,2})\s*日?/g;
  let match: RegExpExecArray | null;
  let found: { time: number; iso: string } | undefined;
  while ((match = re.exec(answer)) !== null) {
    const [, y, m, d] = match;
    const time = Date.UTC(Number(y), Number(m) - 1, Number(d));
    if (!Number.isFinite(time)) continue;
    if (!found || time < found.time) {
      found = { time, iso: `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}` };
    }
  }
  return found;
}

/**
 * 时效核对：题面有目标日期、答案又自曝了更早的数据日期时，返回两者差距。
 * 阈值 30 天：小于一个月的滞后通常不影响结论，超过就值得打回一次。
 */
export function staleDataDate(
  goal: string,
  answer: string,
  toleranceDays = 30,
): { target: string; dataDate: string; days: number } | undefined {
  const target = parseDateIn(goal);
  if (!target) return undefined;
  const data = parseDataDate(answer);
  if (!data) return undefined;
  const days = Math.round((target.time - data.time) / 86_400_000);
  // days > 0：数据比任务要求旧；days < 0：用的是比任务要求更新的实时值
  if (days > toleranceDays || days < -3) return { target: target.iso, dataDate: data.iso, days };
  return undefined;
}

/** 答案是否像「事实型结论」：含书名号、拉丁专名、三位以上数字或引号原话。纯算式/纯数字不算。 */
export function looksLikeFactualAnswer(answer: string): boolean {
  const body = answer.trim();
  if (!body) return false;
  if (/《[^》]{2,}/.test(body)) return true; // 书名号是强信号，短答案也算
  if (body.length < 8) return false;
  if (/^[\s\d+\-*/=().,%^]+$/.test(body)) return false; // 纯算式/纯数字
  if (/[A-Za-z][A-Za-z0-9.-]{2,}/.test(body)) return true;
  if (/\d[\d,.]{2,}/.test(body)) return true;
  if (/[「『"“][^」』"”]{4,}/.test(body)) return true;
  return false;
}

/** 从工具参数里取 URL 的 host；不是网络请求类调用返回空串。 */
function hostOfCall(call: ToolCall): string {
  try {
    const parsed = JSON.parse(call.arguments) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return "";
    const url = (parsed as Record<string, unknown>).url;
    if (typeof url !== "string" || !url.trim()) return "";
    return new URL(url).hostname.toLowerCase();
  } catch {
    return "";
  }
}

/** 工具参数摘要：长内容写文件只显示路径+字数，避免整段正文刷屏终端。 */
function summarizeArgs(name: string, raw: string): string {
  let args: Record<string, unknown>;
  try {
    args = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return clip(raw, 80);
  }
  if (name === "write_file") {
    const path = String(args.path ?? "");
    const content = String(args.content ?? "");
    return `${path}（${content.length} 字）`;
  }
  if (name === "web_fetch") {
    return String(args.url ?? "");
  }
  if (name === "web_search") {
    return `query="${String(args.query ?? "")}" count=${String(args.count ?? 5)}`;
  }
  return clip(raw, 80);
}

/** 题目是否在要一个 Markdown 表格。 */
function isTableTaskGoal(goal: string): boolean {
  return /(?:Markdown\s*表格|表格|markdown\s*table|table)/i.test(goal) && /(?:列名|column|单元格|表头)/i.test(goal);
}

/** 统计回答里表格的单元格数与 NA / 空 / "/" 数量；不是表格返回 null。 */
function tableHoleStats(text: string): { cells: number; missing: number } | null {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith("|") && line.endsWith("|"));
  if (lines.length < 2) return null;
  let cells = 0;
  let missing = 0;
  for (const line of lines) {
    const cols = line.split("|").slice(1, -1).map((cell) => cell.trim());
    if (cols.every((cell) => /^:?-{2,}:?$/.test(cell.replace(/\s/g, "")))) continue;
    for (const cell of cols) {
      cells += 1;
      if (cell === "" || /^(NA|N\/A|n\/a|\/|-|—|未知|暂无)$/.test(cell)) missing += 1;
    }
  }
  return cells > 0 ? { cells, missing } : null;
}

/** 题目是否在要「所有 / 全部 / 哪些」类型的枚举答案。 */
function isEnumerationGoal(goal: string): boolean {
  return /(list\s+all|list\s+every|all\s+(?:of\s+)?the\b|\ball\b|\bwhich\b.{0,30}\b(?:are|were|have|has|contain|contained|satisfy|allow|prohibit)\b|所有|全部|有哪些|列举|逐一|列出)/i.test(
    goal,
  );
}

/** 回答里有多少行是列表项（- / * / 1. / 1、 / 1)）。 */
function countListItems(text: string): number {
  return text.split(/\r?\n/).filter((line) => /^\s*(?:[-*•]|\d+[.)、]|\[\d+\])/.test(line)).length;
}

/** 从题面里抽出要求的列名（「列名依次为：A、B、C」或「column headers: A, B, C」）。 */
function expectedColumnsFromGoal(goal: string): string[] {
  const zh = /列名\s*(?:依次)?\s*(?:为|是)\s*[：:]?\s*([\s\S]*?)(?:。|不要问|$)/.exec(goal);
  const en =
    /columns?(?:\s+headers?)?\s*[:：]\s*([^\n]+)/i.exec(goal) ??
    /column headers?\s+(?:are|is)\s+([^\n]+)/i.exec(goal);
  const raw = (zh?.[1] ?? en?.[1] ?? "").trim().replace(/[。.]\s*$/, "");
  if (!raw) return [];
  return raw
    .split(/[,，、;；]/)
    .map((part) => part.replace(/^\s*and\s+/i, "").trim())
    .filter((part) => part.length > 0);
}

function normalizeColumnName(name: string): string {
  return name
    .replace(/[（(][^）)]*[）)]/g, "")
    .replace(/[\s`*_]/g, "")
    .replace(/[：:]/g, "")
    .toLowerCase();
}

/** 回答的表头（第一条 | 行）里，缺少哪些题面要求的列。 */
function missingTableColumns(text: string, expected: string[]): string[] {
  const first = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.startsWith("|") && line.endsWith("|"));
  if (!first) return expected;
  const header = first.split("|").slice(1, -1).map((cell) => normalizeColumnName(cell));
  return expected.filter((col) => {
    const want = normalizeColumnName(col);
    return !header.some((cell) => cell === want || cell.includes(want) || want.includes(cell));
  });
}

/** 题面里的年份区间（如 2008-2024 年）→ [from, to]。 */
function yearRangeFromGoal(goal: string): [number, number] | null {
  const match = /(19\d{2}|20\d{2})\s*年?\s*[-–—~至到]\s*(19\d{2}|20\d{2})\s*年?/.exec(goal);
  if (!match) return null;
  const from = Number(match[1]);
  const to = Number(match[2]);
  if (!(to > from) || to - from > 50) return null;
  return [from, to];
}

/** 回答里 Markdown 表格的数据行数（不含表头与分隔行）；没有表格 → null。 */
function tableDataRowCount(text: string): number | null {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith("|") && line.endsWith("|"));
  if (lines.length < 2) return null;
  const rows = lines.filter((line) => {
    const cols = line.split("|").slice(1, -1).map((cell) => cell.trim());
    return !cols.every((cell) => /^:?-{2,}:?$/.test(cell.replace(/\s/g, "")));
  });
  return Math.max(0, rows.length - 1);
}

/** 题面是否是多线索/多条件题（编号条件列表，或「满足以下条件」这类说法）。 */
function isMultiClueGoal(goal: string): boolean {
  return (
    /\n\s*1[.、)]\s*[\s\S]*\n\s*2[.、)]\s*/.test(goal) ||
    /(all of the (?:conditions|clues)|following (?:conditions|clues)|conditions below|satisfy all (?:of )?the|以下(?:条件|线索)|满足.{0,6}(?:条件|线索)|所有条件)/i.test(
      goal,
    )
  );
}

/** 是不是全量/表格题：要翻完整列表才能做对。 */
function needsFullListTools(goal: string): boolean {
  return isTableTaskGoal(goal) || /(list\s+all|list\s+every|全量|所有|全部|逐一|列出|有哪些)/i.test(goal);
}
