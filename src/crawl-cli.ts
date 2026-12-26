/**
 * crawl-cli.ts —— 独立爬取任务入口（不走对话、不调用模型）。
 *
 * 用法：
 *   npm run crawl-job -- job.json            # 开始 / 续爬（检查点自动续）
 *   npm run crawl-job -- job.json --status   # 只看进度，不抓
 *   npm run crawl-job -- job.json --refresh  # 重查已访问页找新增链接（增量）
 *   npm run crawl-job -- job.json --no-resume
 *   npm run crawl-job -- job.json --every 60     # 每 60 秒一轮：refresh 增量 + 续爬（Ctrl+C 停）
 *
 * job.json 字段（驼峰或蛇形都接受）：
 *   seed（必填）, allow_hosts / allowHosts, max_pages / maxPages,
 *   max_depth / maxDepth, rate_limit_ms / rateLimitMs, match,
 *   output, resume, refresh, workspace（相对 job.json 所在目录）
 *
 * 输出：结果 JSONL（默认 crawl/<host>.jsonl）+ 检查点 .state.json。
 */
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

import { crawlStatusTool, runCrawl, type CrawlJob } from "./core/tools/crawl-site";

interface JobFile extends CrawlJob {
  allow_hosts?: string[];
  wait_ms?: number;
  max_retries?: number;
  retry_base_ms?: number;
  max_pages?: number;
  max_depth?: number;
  rate_limit_ms?: number;
  workspace?: string;
}

const USAGE = [
  "用法：npm run crawl-job -- <job.json> [--status] [--refresh] [--no-resume]",
  "job.json 例：{ \"seed\": \"https://example.com/news/\", \"max_pages\": 20, \"max_depth\": 2, \"match\": \"招聘\" }",
].join("\n");

export function normalizeJob(raw: JobFile): CrawlJob & { workspace?: string } {
  const job: CrawlJob & { workspace?: string } = { seed: String(raw.seed ?? "").trim() };
  const allowHosts = raw.allowHosts ?? raw.allow_hosts;
  if (Array.isArray(allowHosts)) job.allowHosts = allowHosts.filter((x): x is string => typeof x === "string");
  const maxPages = raw.maxPages ?? raw.max_pages;
  if (typeof maxPages === "number") job.maxPages = maxPages;
  const maxDepth = raw.maxDepth ?? raw.max_depth;
  if (typeof maxDepth === "number") job.maxDepth = maxDepth;
  const rateLimitMs = raw.rateLimitMs ?? raw.rate_limit_ms;
  if (typeof rateLimitMs === "number") job.rateLimitMs = rateLimitMs;
  if (typeof raw.match === "string") job.match = raw.match;
  if (typeof raw.output === "string") job.output = raw.output;
  if (typeof raw.resume === "boolean") job.resume = raw.resume;
  if (typeof raw.refresh === "boolean") job.refresh = raw.refresh;
  if (typeof raw.concurrency === "number") job.concurrency = raw.concurrency;
  if (raw.fields && typeof raw.fields === "object") job.fields = raw.fields;
  if (typeof raw.render === "boolean") job.render = raw.render;
  if (typeof raw.jsonld === "boolean") job.jsonld = raw.jsonld;
  if (typeof raw.cookies === "boolean") job.cookies = raw.cookies;
  if (raw.headers && typeof raw.headers === "object") job.headers = raw.headers as Record<string, string>;
  const waitMs = raw.waitMs ?? raw.wait_ms;
  if (typeof waitMs === "number") job.waitMs = waitMs;
  if (Array.isArray(raw.include)) job.include = raw.include.filter((x): x is string => typeof x === "string");
  if (Array.isArray(raw.exclude)) job.exclude = raw.exclude.filter((x): x is string => typeof x === "string");
  if (typeof raw.sitemap === "boolean") job.sitemap = raw.sitemap;
  const maxRetries = raw.maxRetries ?? raw.max_retries;
  if (typeof maxRetries === "number") job.maxRetries = maxRetries;
  const retryBaseMs = raw.retryBaseMs ?? raw.retry_base_ms;
  if (typeof retryBaseMs === "number") job.retryBaseMs = retryBaseMs;
  if (typeof raw.workspace === "string") job.workspace = raw.workspace;
  return job;
}

export async function main(argv: string[]): Promise<number> {
  const args = argv.slice(2);
  const flags = new Set(args.filter((arg) => arg.startsWith("--")));
  const jobFile = args.find((arg) => !arg.startsWith("--"));
  if (!jobFile) {
    console.error(USAGE);
    return 1;
  }
  let raw: JobFile;
  try {
    raw = JSON.parse(await readFile(resolve(jobFile), "utf8")) as JobFile;
  } catch (error) {
    console.error(`读取任务文件失败：${(error as Error).message}`);
    return 1;
  }
  const job = normalizeJob(raw);
  if (!job.seed) {
    console.error("job.json 缺少 seed");
    return 1;
  }
  const workspace = job.workspace ? resolve(dirname(resolve(jobFile)), job.workspace) : process.cwd();

  if (flags.has("--status")) {
    const result = await crawlStatusTool.run(
      { seed: job.seed, ...(job.output ? { output: job.output } : {}) },
      { workspace, sessionId: "crawl-cli" },
    );
    const stream = result.ok ? console.log : console.error;
    stream(result.content);
    return result.ok ? 0 : 1;
  }

  if (flags.has("--refresh")) job.refresh = true;
  if (flags.has("--no-resume")) job.resume = false;

  // --every <秒>：定时循环（每轮 refresh 重查已访问页 + 续爬）；Ctrl+C 停
  const everyIdx = args.indexOf("--every");
  const everyRaw = everyIdx >= 0 ? args[everyIdx + 1] : undefined;
  const everySec = everyRaw ? Number(everyRaw) : 0;
  if (everyIdx >= 0 && !(everySec > 0)) {
    console.error("--every 需要一个正数（秒）");
    return 1;
  }

  const sleep = (ms: number) => new Promise<void>((resolveSleep) => setTimeout(resolveSleep, ms));

  try {
    let first = true;
    for (;;) {
      if (!first) job.refresh = true; // 后续轮次做增量重查
      first = false;
      const summary = await runCrawl(job, {
        workspace,
        onLog: (line) => console.error(line),
      });
      console.log(`本次新抓 ${summary.fetched} 页（命中 ${summary.matched} 页匹配）；跳过 ${summary.skipped}，失败 ${summary.failed}，队列剩余 ${summary.pending}`);
      console.log(`结果：${summary.output}  检查点：${summary.state}`);
      if (!(everySec > 0)) return 0;
      console.log(`下一轮 ${everySec} 秒后（Ctrl+C 停止）…`);
      await sleep(everySec * 1000);
    }
  } catch (error) {
    console.error(`爬取失败：${(error as Error).message}`);
    return 1;
  }
}

// 作为脚本运行时执行；被 import（测试等）时不起作用
if (process.argv[1] && /crawl-cli\.(?:ts|js|mjs)$/.test(process.argv[1])) {
  main(process.argv).then((code) => {
    process.exitCode = code;
  });
}
