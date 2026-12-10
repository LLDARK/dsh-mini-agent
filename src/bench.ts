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

  // 只加载项目根目录的 .env（搜索工具用的 key）。--baseurl/--key 来自 Runner，
  // 不会被 .env 覆盖：provider 用的是显式传进去的值。
  loadEnv(".env", PROJECT_ROOT);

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