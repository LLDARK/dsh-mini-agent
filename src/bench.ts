/**
 * bench.ts —— Harness Bench 无头入口（程序名 dsh）。
 *
 * Runner 的调用形状是固定的：
 *
 *   dsh --baseurl <模型地址> --key <临时凭据> prompt "<完整提示词>"
 *
 * 约定只有两条：stdout 里必须有一对 <hb_result>…</hb_result>，块内一个 JSON 对象；
 * 进程必须以 0 退出。其余输出（进度、错误、调试）一律走 stderr，因为 Runner 会
 * 忽略标记外的日志，但**不会**忽略混进标记里的东西。
 *
 * 这一层刻意做得很薄：解析 → 跑 → 打印。真正的逻辑都在 core/bench 里，
 * 这样 CLI、自测脚本、单元测试能测到同一份实现。
 */
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadEnv } from "./core/env";
import { BenchArgError, benchUsage, parseBenchArgs, redact } from "./core/bench/args";
import { runBench } from "./core/bench/run";
import { formatResultBlock } from "./core/bench/results";

const HERE = dirname(fileURLToPath(import.meta.url));
/** 项目根目录：src/bench.ts 的上一级。.env 从这里读，而不是从题目工作目录读。 */
const PROJECT_ROOT = join(HERE, "..");

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  if (argv.includes("--help") || argv.includes("-h")) {
    process.stderr.write(`${benchUsage()}\n`);
    return 0;
  }

  let args;
  try {
    args = parseBenchArgs(argv);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    process.stderr.write(`[bench] 参数错误：${detail}\n${benchUsage()}\n`);
    return 2;
  }

  // 跑分模式默认**不**读本地 .env：
  //   1) 平台只授权本题的 --baseurl/--key，本地密钥不该参与；
  //   2) 新版平台会用临时代理检查 Agent 的对外请求，检测到第三方大模型请求会终止本题，
  //      而 .env 里的 search/tavily key 会让工具去调外部服务，容易被误判。
  // 确实需要本地检索后端时显式打开 DSH_BENCH_LOAD_ENV=1。
  if (process.env.DSH_BENCH_LOAD_ENV === "1") {
    loadEnv(".env", PROJECT_ROOT);
  }

  // 新版平台要求所有出站请求经过它注入的代理，而 Node 的 fetch 默认不读
  // HTTP_PROXY/HTTPS_PROXY，必须靠 NODE_USE_ENV_PROXY=1 打开（由 dsh.exe 启动器注入）。
  // 这一层只做检查：没打开就明确报出来，省得预检失败时还要猜原因。
  if ((process.env.HTTPS_PROXY || process.env.HTTP_PROXY) && process.env.NODE_USE_ENV_PROXY !== "1") {
    process.stderr.write("[bench] 警告：检测到代理环境变量但 NODE_USE_ENV_PROXY 未开启，出站请求可能绕过代理\n");
  }

  const scrub = redact(args.key);
  const log = (message: string): void => {
    process.stderr.write(`${scrub(message)}\n`);
  };

  try {
    const outcome = await runBench({
      args,
      cwd: process.cwd(),
      log,
    });

    const block = formatResultBlock({
      ...outcome.result,
      answer: scrub(outcome.result.answer),
    });
    process.stdout.write(`${block}\n`);

    log(
      `[bench] 完成：${outcome.turns} 轮 / ${outcome.toolCalls} 次工具 / ${outcome.result.outputs.length} 个产物 / ${outcome.reason}`,
    );
    return 0;
  } catch (error) {
    const detail = error instanceof Error ? error.stack ?? error.message : String(error);
    process.stderr.write(`[bench] 运行失败：${scrub(detail)}\n`);
    return 1;
  }
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error) => {
    process.stderr.write(`[bench] 未捕获异常：${error instanceof Error ? error.stack : String(error)}\n`);
    process.exitCode = 1;
  });