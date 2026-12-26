/**
 * core/bench/run.ts —— 跑分模式的一次完整作答。
 *
 * 一次调用做五件事：
 *   1. 用 Runner 给的 baseurl/key 建模型客户端（不碰本地 .env 里的对话配置）；
 *   2. 装配「搜索 + 读页面 + 文件」这套最小工具集，跑 agent 主循环；
 *   3. 把会话事件投影成轨迹 jsonl，写到本题工作目录；
 *   4. 收集本次新产生的文件作为产物；
 *   5. 返回 { answer, outputs, trace } —— 由调用方负责打印那个标记块。
 *
 * 时间预算是硬约束：Runner 单题 180 秒，进程被杀掉就什么都交不上。所以在主循环里
 * 留了「截止前强制收尾」的通道，这里只负责把截止时间算出来传进去。
 */
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { AgentLoop } from "../agent-loop";
import { DeepSeekProvider } from "../llm/client";
import { Session } from "../session";
import { ToolRegistry } from "../tools/registry";
import { createCrawlerRegistry } from "../crawler-profile";
import { fetchPageTool } from "../tools/fetch-page";
import { extractLinksTool } from "../tools/extract-links";
import { readFileTool, writeFileTool } from "../tools/fs-tools";
import { webSearchTool } from "../tools/web-search";
import type { BenchArgs } from "./args";
import { buildBenchPrompt } from "./prompt";
import { selectBenchCoreTools } from "./toolset";
import { buildTrace, serializeTrace, validateTrace } from "./trace";
import { collectImageAttachments } from "./attachments";
import { debugEnabled, dumpDebug } from "./debug";
import { describeFiles } from "./outputs";
import { ensureAnswer, type BenchOutput, type BenchResult } from "./results";

/** 单题硬超时（毫秒）。数据集策略是 180 秒，这里留 8 秒给收尾与写盘。 */
const DEFAULT_TASK_TIMEOUT_MS = 180_000;
const SAFETY_MARGIN_MS = 8_000;
/**
 * 留给「强制收尾」那一次模型请求的时间。
 * 收尾请求本身也是一次完整的 chat 调用，必须比模型超时宽一点，否则它刚开始就被掐掉。
 */
const FINAL_RESERVE_MS = 55_000;
/** 模型单次请求超时：必须小于 FINAL_RESERVE_MS，收尾那一轮才来得及。 */
const MODEL_TIMEOUT_MS = 50_000;
const DEFAULT_MAX_TURNS = 24;
const DEFAULT_SEARCH_BUDGET = 24;

export interface BenchRunOptions {
  args: BenchArgs;
  /** 本题工作目录，Runner 会在一个临时目录里启动，通常就是 process.cwd()。 */
  cwd: string;
  /** 日志出口，默认写 stderr（stdout 只能有结果块）。 */
  log?: (line: string) => void;
}

export interface BenchRunOutcome {
  result: BenchResult;
  sessionId: string;
  turns: number;
  toolCalls: number;
  reason: string;
}

/**
 * 模型名候选。Runner 只说「模型由平台指定」，不告诉我们叫什么，
 * 所以从最可能的名字开始试，服务端说「没有这个模型」时自动换下一个。
 */
export function modelCandidates(args: BenchArgs): string[] {
  const list = [
    args.model,
    process.env.DSH_BENCH_MODEL,
    // 平台签发的凭据里已经写明本题用的模型（deepseek-v4.1-flash），优先按它来
    process.env.DSH_MODEL_HINT,
    "deepseek-v4.1-flash",
    "deepseek-chat",
  ].filter((name): name is string => Boolean(name && name.trim()));
  return [...new Set(list)];
}

/**
 * 跑分模式的工具集：查资料（搜索 / 抓正文 / 抽链接）+ 写文件。
 * 不注册 list_dir：跑分没有浏览本地目录的需求，留着只会诱导模型误读工作区；
 * 也不注册 image_search / web_fetch：交互专用，省 token 也省误判。
 */
export function createBenchRegistry(): ToolRegistry {
  // 与本地交互共用同一份工具面定义，避免两处漂移；
  // 但 render_page 在跑分环境会让平台网络检测判定「无法验证 HTTPS 连接」并中止整题，
  // 所以跑分侧不暴露它（交互模式仍可用）。
  return createCrawlerRegistry({ renderPage: false });
}

function taskTimeoutMs(): number {
  const raw = Number(process.env.DSH_BENCH_TASK_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 10_000 ? raw : DEFAULT_TASK_TIMEOUT_MS;
}

export async function runBench(options: BenchRunOptions): Promise<BenchRunOutcome> {
  const startedAt = Date.now();
  const log = options.log ?? ((line: string) => process.stderr.write(`${line}\n`));
  const timeout = taskTimeoutMs();
  const deadlineAt = startedAt + timeout - SAFETY_MARGIN_MS;
  // 收尾预留按总预算缩放：180 秒的题留 54 秒，自测用 60 秒时留 18 秒。
  // 固定值会让「总预算 < 预留」的配置一开局就判定超时，连一次工具都调不出来。
  const finalReserveMs = Math.min(FINAL_RESERVE_MS, Math.max(12_000, Math.round(timeout * 0.3)));
  const maxTurns = options.args.maxTurns ?? DEFAULT_MAX_TURNS;
  const searchBudget = DEFAULT_SEARCH_BUDGET;

  const provider = new DeepSeekProvider({
    apiKey: options.args.key,
    baseUrl: options.args.baseUrl,
    models: modelCandidates(options.args),
    // 事实题要稳定复现，温度压到最低；重试只给一次，避免在临近截止时把时间花在退避上
    temperature: 0.1,
    // 平台代理偶尔会在握手/转发上抖一下，多重试一次比整题作废划算
    maxRetries: 2,
    timeoutMs: MODEL_TIMEOUT_MS,
  });

  const registry = createBenchRegistry();
  // 会话落在本题工作目录里，而不是系统临时目录：
  //   1) 跑分环境只保证「本题目录」可写，写别处可能直接被拒（EPERM）；
  //   2) 崩溃后残留的事件流就在题目目录里，便于事后复盘。
  // 目录名用 .harness，产物清单只认 write_file 写过的文件，不会把它当成交付物。
  const session = Session.open({
    dir: join(options.cwd, ".harness", "sessions"),
    workspace: options.cwd,
  });

  let systemPrompt = "";
  const loop = new AgentLoop({
    provider,
    registry,
    session,
    workspace: options.cwd,
    maxTurns,
    searchBudget,
    deadlineAt,
    finalReserveMs,
    // 跑分只考答案：关掉文件/链接/图片的交付物兜底，否则一句「链接」就会骗走一整轮
    deliverables: false,
    // 「检索饱和，说清找到/没找到」那句是给交互找链接用的，跑分里会直接把模型推向放弃
    saturationNudge: false,
    // 跑分模式不允许交白卷：终稿若含「没找到/无法确定」，打回一次要求给出候选 + 最可能值
    rejectGiveUp: true,
    // 零工具事实答案等于凭记忆作答：打回一次要求先检索（交互模式不启用）
    toolFreeGuard: true,
    // 思考过程落进 session 作为审计证据（不投影、不进请求）
    persistReasoning: true,
    // 渐进式披露：初始只暴露核心工具，其余通过 load_tools 按需启用
    progressiveTools: true,
    // 按题面裁剪首轮核心工具：纯问答只给 web_search + fetch_page（其余走 load_tools）\n    coreTools: selectBenchCoreTools(options.args.prompt),
    maxInputTokens: 100_000,
    keepRecentMessages: 16,
    systemPrompt: (context) => {
      const prompt = buildBenchPrompt({
        workspace: context.workspace,
        tools: context.tools,
        maxTurns: context.maxTurns,
        model: context.model,
        deadlineAt: context.deadlineAt,
        searchesUsed: context.searchesUsed,
        searchBudget,
      });
      if (!systemPrompt) systemPrompt = prompt;
      return prompt;
    },
    log,
  });

  // 兜底闸门：就算主循环里没来得及收尾，也不能让进程活过题目的硬超时。
  // 被 abort 时主循环会把已有结论当作答案返回，至少还能交一卷。
  const controller = new AbortController();
  const backstop = setTimeout(() => controller.abort(), Math.max(5_000, taskTimeoutMs() - 4_000));
  let run;
  try {
    // 附件先落地：索引图这类附件不看图是答不出来的，必须在第一次请求前就变成多模态输入。
    const attachments = await collectImageAttachments(options.args.prompt, options.cwd, controller.signal);
    const goal = attachments.notes.length > 0
      ? `${options.args.prompt}\n\n（系统提示：${attachments.notes.join("")}）`
      : options.args.prompt;
    if (attachments.images.length > 0) {
      log(`[bench] 已载入 ${attachments.images.length} 张图片附件`);
    }
    run = await loop.run(goal, controller.signal, attachments.images);
  } finally {
    clearTimeout(backstop);
  }

  const traceRecords = buildTrace(session.all, {
    systemPrompt: systemPrompt || buildBenchPrompt({
      workspace: options.cwd,
      tools: registry.schemas(),
      maxTurns,
      model: provider.name,
      searchBudget,
    }),
    startedAt,
  });
  const problems = validateTrace(traceRecords);
  if (problems.length > 0) {
    // 轨迹不合格会让本题直接判 output_error；这里不抛错，先把问题暴露在 stderr 上
    log(`[bench] 轨迹自检发现 ${problems.length} 个问题：${problems.slice(0, 3).join("；")}`);
  }

  const tracePath = join(options.cwd, "bench_trace.jsonl");
  await mkdir(options.cwd, { recursive: true });
  await writeFile(tracePath, serializeTrace(traceRecords), "utf8");

  // 只交 agent 真正写过的文件（write_file 的返回值）：题目目录里预置的附件、
  // 本地调试留下的日志都不该冒充产物，交错了反而会让判分端读到无关内容。
  const outputs: BenchOutput[] = await describeFiles(
    options.cwd,
    run.files.map((file) => file.path).filter((path) => Boolean(path)),
  );

  // 黑匣子：逐题留存「题目 / 答案 / 工具调用」，事后才能复盘为什么错
  if (debugEnabled()) {
    const dir = await dumpDebug({
      prompt: options.args.prompt,
      answer: ensureAnswer(run.text),
      tracePath,
      events: session.all,
      startedAt,
      extra: { turns: run.turns, toolCalls: run.toolCalls, reason: run.reason },
    });
    if (dir) log(`[bench] 调试记录：${dir}`);
  }

  return {
    result: {
      answer: ensureAnswer(run.text),
      outputs,
      trace: tracePath,
    },
    sessionId: session.id,
    turns: run.turns,
    toolCalls: run.toolCalls,
    reason: run.reason,
  };
}