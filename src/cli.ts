/**
 * cli.ts —— kun 命令行入口。
 *
 *   kun "抓取 https://example.com 并总结"   # 直接跑一个目标
 *   kun                                   # 交互模式，exit 退出
 *
 * 只做参数解析与输出调度，视觉走 ./cli/ui，能力都在 core 里。
 */
import { loadEnv } from "./core/env";
import { createAgent } from "./core/agent";
import { summarizeToolHistory } from "./core/session/tool-history";
import { createInterface } from "node:readline/promises";
import * as ui from "./cli/ui";

interface CliOptions {
  task?: string;
  workspace: string;
  sessionId?: string;
  maxTurns: number;
}

function parseArgs(argv: string[]): CliOptions {
  const options: CliOptions = { workspace: process.cwd(), maxTurns: 6 };

  // 这些选项后面跟一个值，值不能被当成任务目标
  const VALUE_OPTIONS = new Set(["--task", "--workspace", "--session", "--max-turns"]);
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    const prev = argv[i - 1];
    if (arg === undefined) continue;
    // kun "目标文字" —— 第一个既不是选项、也不是选项值的参数，直接当作任务目标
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
  const result = await agent.run(goal);
  const elapsed = ((Date.now() - started) / 1000).toFixed(1);

  ui.result({
    reason: result.reason,
    turns: result.turns,
    toolCalls: result.toolCalls,
    elapsed,
    text: result.text,
  });

  const history = summarizeToolHistory(agent.session.all);
  ui.toolTable(history);
  ui.sessionLine(agent.session.size, agent.session.file);
  console.log("");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
