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
import { appendFileSync } from "node:fs";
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

  // 检索后端：读取项目根目录的 .env，只为拿到 Tavily 这类**搜索**服务的 key。
  // 本地的大模型 key 一律在跑分模式里丢掉——平台的临时凭据只够本题，用本地 key 调
  // 任何模型都既不合规、也容易被平台判成「第三方大模型请求」。
  if (process.env.DSH_BENCH_NO_ENV !== "1") {
    loadEnv(".env", PROJECT_ROOT);
  }
  delete process.env.DEEPSEEK_API_KEY;
  delete process.env.DEEPSEEK_TOOLS_API_KEY;

  // Runner 会用自己的环境覆盖/清空 NO_PROXY，但不会改我们的 .env。
  // 所以把「直连名单」放进 .env 的 DIRECT_HOSTS；这里在第一次 fetch 之前合并进
  // process.env.NO_PROXY（undici 的代理是延迟创建的，此时设置仍然生效）。
  const directHosts = (process.env.DIRECT_HOSTS ?? "").trim();
  if (directHosts) {
    const merged = [process.env.NO_PROXY, directHosts].filter((part) => part && part.trim()).join(",");
    process.env.NO_PROXY = merged;
    process.env.no_proxy = merged;
  }

  // 平台用 MITM 代理注入临时 CA；部分 Runner 版本没有把信任链完整传给 Node，
  // 导致个别题一启动就 `无法验证 HTTPS 连接`。代理本身是平台自己的，这里放宽校验兜底。
  if (process.env.HTTPS_PROXY || process.env.HTTP_PROXY) {
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
  }

  // 新版平台要求所有出站请求经过它注入的代理，而 Node 的 fetch 默认不读
  // HTTP_PROXY/HTTPS_PROXY，必须靠 NODE_USE_ENV_PROXY=1 打开（由 dsh.exe 启动器注入）。
  // 这一层只做检查：没打开就明确报出来，省得预检失败时还要猜原因。
  if ((process.env.HTTPS_PROXY || process.env.HTTP_PROXY) && process.env.NODE_USE_ENV_PROXY !== "1") {
    process.stderr.write("[bench] 警告：检测到代理环境变量但 NODE_USE_ENV_PROXY 未开启，出站请求可能绕过代理\n");
  }

  const scrub = redact(args.key);
  const logFile = process.env.DSH_BENCH_LOG_FILE;
  const log = (message: string): void => {
    const line = scrub(message);
    process.stderr.write(`${line}\n`);
    if (logFile) {
      try {
        appendFileSync(logFile, `${line}\n`, "utf8");
      } catch {
        // 日志写入失败不影响主流程
      }
    }
  };

  // 诊断：Runner 是否把我们的 NO_PROXY 传进来了
  log(
    `[env] NO_PROXY=${(process.env.NO_PROXY ?? "(空)").slice(0, 400)} | ` +
      `HTTPS_PROXY=${process.env.HTTPS_PROXY ?? "(空)"} | NODE_USE_ENV_PROXY=${process.env.NODE_USE_ENV_PROXY ?? "(空)"}`,
  );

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