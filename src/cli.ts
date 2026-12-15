/**
 * cli.ts —— Geass 命令行入口。
 *
 *   Geass "抓取 https://example.com 并总结"   # 直接跑一个目标
 *   Geass                                   # 交互模式，exit 退出
 *
 * 只做参数解析与输出调度，视觉走 ./cli/ui，能力都在 core 里。
 */
import { envInt, loadEnv } from "./core/env";
import { createAgent } from "./core/agent";
import { createInterface } from "node:readline/promises";
import * as ui from "./cli/ui";

interface CliOptions {
  task?: string;
  workspace: string;
  sessionId?: string;
  maxTurns: number;
  /** crawler（默认）= 跑分口径；default = 旧的宽松交互口径。 */
  profile: "crawler" | "default";
}

function parseArgs(argv: string[]): CliOptions {
  // 轮数给足：复杂调研常常要「搜 → 读原文 → 补搜 → 再核对」，12 轮会在半路被截断。
  const options: CliOptions = { workspace: process.cwd(), maxTurns: envInt("KUN_MAX_TURNS", 20), profile: "crawler" };

  // 这些选项后面跟一个值，值不能被当成任务目标
  const VALUE_OPTIONS = new Set(["--task", "--workspace", "--session", "--max-turns", "--profile"]);
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    const prev = argv[i - 1];
    if (arg === undefined) continue;
    // Geass "目标文字" —— 第一个既不是选项、也不是选项值的参数，直接当作任务目标
    const isOptionValue = prev !== undefined && VALUE_OPTIONS.has(prev);
    if (!arg.startsWith("--") && !isOptionValue && options.task === undefined) {
      options.task = arg;
      continue;
    }
    switch (arg) {
      case "--task":
        options.task = next;
        i += 1;
        break;
      case "--workspace":
        options.workspace = next ?? options.workspace;
        i += 1;
        break;
      case "--session":
        options.sessionId = next;
        i += 1;
        break;
      case "--max-turns":
        options.maxTurns = Number(next ?? options.maxTurns);
        i += 1;
        break;
      case "--profile":
        options.profile = next === "default" ? "default" : "crawler";
        i += 1;
        break;
      case "-h":
      case "--help":
        ui.help();
        process.exit(0);
        break;
    }
  }

  if (options.task !== undefined && (options.task.trim() === "" || options.task.startsWith("--"))) {
    console.error(`非法目标："${options.task}"。请检查命令是否重复传了 --task。`);
    process.exit(2);
  }

  return options;
}

async function main(): Promise<void> {
  loadEnv();
  const options = parseArgs(process.argv.slice(2));
  const modelName = process.env.DEEPSEEK_MODEL ?? "deepseek-flash";
  const providerName = process.env.DEEPSEEK_API_KEY ? `deepseek:${modelName}` : "未配置 API Key";
  const backends = process.env.SEARCH_BACKEND ?? "fusion";
  ui.banner({
    profile: options.profile,
    version: "0.1",
    model: providerName,
    workspace: options.workspace,
    maxTurns: options.maxTurns,
    backends,
  });

  const agent = createAgent({
    workspace: options.workspace,
    sessionId: options.sessionId,
    maxTurns: options.maxTurns,
    // 默认与跑分同口径（工具面/预算/门禁/提示词）；--profile default 退回旧交互
    profile: options.profile,
    log: (line) => ui.agentLog(line),
  });

  const goals: string[] = [];
  if (options.task) {
    goals.push(options.task);
  } else {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    let closed = false;
    rl.on("close", () => { closed = true; });
    for (;;) {
      if (closed) break;
      let input: string;
      try {
        input = (await rl.question(`\n${ui.prompt()}`)).trim();
      } catch (error) {
        if ((error as Error).name === "AbortError") break;
        throw error;
      }
      if (!input || input === "exit" || input === "quit") break;
      goals.push(input);
      await runOnce(agent, input);
      goals.pop();
    }
    if (!closed) rl.close();
    return;
  }

  for (const goal of goals) {
    await runOnce(agent, goal);
  }
}

async function runOnce(agent: ReturnType<typeof createAgent>, goal: string): Promise<void> {
  ui.section("目标");
  ui.goal(goal);
  const started = Date.now();

  // 当前回合的取消信号：Ctrl+C 只取消正在跑的这一轮，不直接杀进程。
  // 第一次 Ctrl+C 触发 abort；监听器是一次性的，若工具清理太慢，再按一次即按默认行为退出。
  const controller = new AbortController();
  const onSigint = (): void => {
    if (controller.signal.aborted) return;
    controller.abort();
    ui.agentLog("[loop] 收到中断，正在取消当前回合");
  };
  process.once("SIGINT", onSigint);

  let result: Awaited<ReturnType<typeof agent.run>>;
  try {
    result = await agent.run(goal, controller.signal);
  } finally {
    process.off("SIGINT", onSigint);
  }
  const elapsed = ((Date.now() - started) / 1000).toFixed(1);

  ui.result({
    reason: result.reason,
    turns: result.turns,
    toolCalls: result.toolCalls,
    elapsed,
    text: result.text,
    files: result.files,
    links: result.links,
  });

  console.log("");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
