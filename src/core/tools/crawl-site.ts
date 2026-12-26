/**
 * crawl_site：带任务状态的站点爬取（探针 → 队列 → 去重 → 限速 → 落盘 → 续爬）。
 *
 * 与 fetch_page 的区别：
 *   - fetch_page 是「打开一页」的一次性动作；
 *   - crawl_site 是一个持久的爬取任务：把一个种子页按 BFS 扩到同站多个页面，
 *     遵守 robots.txt、按域名限速、按 URL 去重、结果按 JSONL 追加落盘，
 *     并把队列/已访问/产出状态保存到检查点文件——重复调用会从断点续爬，
 *     只抓新增页面（增量）。
 *
 * 只抓 https（本机回环地址除外）：明文 HTTP 会被平台代理拦下并中止整题。
 */
import { createHash } from "node:crypto";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";

import { decodeHtml, htmlToText } from "./fetch-page";
import { renderHtml } from "./render-page";
import type { Tool, ToolResult } from "../types";

const UA = "GeassCrawler/0.1 (+crawl_site)";
const DEFAULT_MAX_PAGES = 10;
const HARD_MAX_PAGES = 100;
const DEFAULT_MAX_DEPTH = 2;
const DEFAULT_RATE_LIMIT_MS = 800;

const SKIP_EXT = /\.(?:jpg|jpeg|png|gif|webp|svg|ico|css|js|json|xml|pdf|zip|rar|7z|gz|tar|mp3|mp4|mov|avi|woff2?|ttf|eot)(?:[?#]|$)/i;

export interface CrawlState {
  version: 1;
  seed: string;
  visited: string[];
  pending: Array<{ url: string; depth: number; refetch?: boolean }>;
  /** 已访问页面当时的深度：refresh 时用来以同样的深度重查。 */
  depths?: Record<string, number>;
  fetched: number;
  skipped: number;
  failed: number;
  createdAt: string;
  updatedAt: string;
}

export interface CrawlSummary {
  fetched: number;
  matched: number;
  skipped: number;
  failed: number;
  /** 条件请求返回 304（内容未变更）的页数 */
  notModified: number;
  /** refresh 时发现内容变更（contentHash 变了）的页数 */
  changed: number;
  pending: number;
  output: string;
  state: string;
}

/** 断点/检查点文件的默认位置（相对工作区）。 */
function pathsFor(workspace: string, host: string, outputArg?: string) {
  const safeHost = host.replace(/[^a-z0-9.-]/gi, "_");
  const outputRel = outputArg && outputArg.trim() ? outputArg.trim() : `crawl/${safeHost}.jsonl`;
  const outputAbs = resolve(workspace, outputRel);
  if (relative(workspace, outputAbs).startsWith("..")) {
    throw new Error(`output 必须位于工作区内：${outputRel}`);
  }
  const stateAbs = `${outputAbs}.state.json`;
  return { outputAbs, stateAbs, outputRel };
}

/** robots.txt 的简化解析：支持 * 通配与 $ 结尾，按最长匹配、同长 Allow 优先。 */
function robotsAllows(robots: string, url: URL): boolean {
  if (!robots) return true;
  const lines = robots.split(/\r?\n/);
  let applies = false;
  let sawGroup = false;
  const rules: Array<{ allow: boolean; pattern: string }> = [];
  for (const raw of lines) {
    const line = raw.replace(/#.*$/, "").trim();
    if (!line) continue;
    const idx = line.indexOf(":");
    if (idx < 0) continue;
    const key = line.slice(0, idx).trim().toLowerCase();
    const value = line.slice(idx + 1).trim();
    if (key === "user-agent") {
      // 新组开始：只有匹配 * 或本 UA 的组才生效
      applies = value === "*" || UA.toLowerCase().includes(value.toLowerCase());
      sawGroup = true;
      continue;
    }
    if (!applies) continue;
    if (key === "allow") rules.push({ allow: true, pattern: value });
    else if (key === "disallow") rules.push({ allow: false, pattern: value });
  }
  if (!sawGroup || rules.length === 0) return true;

  const path = url.pathname + url.search;
  const toRegex = (pattern: string) => {
    const anchored = pattern.endsWith("$");
    const body = anchored ? pattern.slice(0, -1) : pattern;
    const escaped = body.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
    return new RegExp(`^${escaped}${anchored ? "$" : ""}`);
  };
  let best: { allow: boolean; length: number } | undefined;
  for (const rule of rules) {
    if (!rule.pattern) continue;
    let matched = false;
    try {
      matched = toRegex(rule.pattern).test(path);
    } catch {
      matched = path.startsWith(rule.pattern);
    }
    if (!matched) continue;
    const length = rule.pattern.length;
    if (!best || length > best.length || (length === best.length && rule.allow && !best.allow)) {
      best = { allow: rule.allow, length };
    }
  }
  return best ? best.allow : true;
}

function hostAllowed(url: URL, allowHosts: string[], seedHost: string): boolean {
  const host = url.hostname.toLowerCase();
  if (allowHosts.length === 0) return host === seedHost;
  return allowHosts.some((item) => {
    const normalized = item.toLowerCase().replace(/^\./, "");
    return host === normalized || host.endsWith(`.${normalized}`);
  });
}

/** URL 过滤：include（任一命中）+ exclude（任一命中即排除）；正则优先，失败退化为子串匹配。 */
function passUrlFilters(value: string, include: string[], exclude: string[]): boolean {
  const matches = (pattern: string): boolean => {
    try {
      return new RegExp(pattern, "i").test(value);
    } catch {
      return value.toLowerCase().includes(pattern.toLowerCase());
    }
  };
  if (exclude.some(matches)) return false;
  if (include.length > 0 && !include.some(matches)) return false;
  return true;
}

/** 从 sitemap.xml（支持 sitemap index 嵌套）收集 URL，最多 200 条 / 5 个 sitemap 文件。 */
async function loadSitemapUrls(
  origin: string,
  sitemapUrls: string[],
  signal?: AbortSignal,
  limit = 200,
): Promise<string[]> {
  const boundaries = new Set<string>([`${origin}/sitemap.xml`, ...sitemapUrls]);
  const queue = [...boundaries];
  const fetched = new Set<string>();
  const urls: string[] = [];
  while (queue.length > 0 && fetched.size < 5 && urls.length < limit) {
    const next = queue.shift()!;
    if (fetched.has(next)) continue;
    fetched.add(next);
    try {
      const response = await fetch(next, {
        headers: { "user-agent": UA },
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(8000)]) : AbortSignal.timeout(8000),
      });
      if (!response.ok) continue;
      const body = await response.text();
      const isIndex = /<sitemapindex/i.test(body);
      for (const match of body.matchAll(/<loc>\s*([^<]+?)\s*<\/loc>/gi)) {
        const loc = (match[1] ?? "").trim();
        if (!loc) continue;
        if (isIndex) {
          if (queue.length + fetched.size < 5) queue.push(loc);
        } else if (urls.length < limit) {
          urls.push(loc);
        }
      }
    } catch {
      // sitemap 拉不到不影响主流程
    }
  }
  return urls;
}
function isLoopback(url: URL): boolean {
  return ["localhost", "127.0.0.1", "::1", "[::1]"].includes(url.hostname);
}

function extractLinks(html: string, baseUrl: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const re = /<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(html)) !== null) {
    const raw = (match[1] ?? "").trim();
    if (!raw || raw.startsWith("#") || /^(?:javascript|mailto|tel|data):/i.test(raw)) continue;
    let absolute: URL;
    try {
      absolute = new URL(raw, baseUrl);
    } catch {
      continue;
    }
    if (!/^https?:$/i.test(absolute.protocol)) continue;
    if (SKIP_EXT.test(absolute.pathname)) continue;
    absolute.hash = "";
    const value = absolute.toString();
    if (seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

const sleep = (ms: number) => new Promise<void>((resolveSleep) => setTimeout(resolveSleep, ms));

interface RobotsFetchResult {
  text: string;
  status: number;
  /** robots.txt 5xx / 429 / 网络错误 → 保守视为禁止抓取（Crawlee 同口径） */
  disallowAll: boolean;
}

async function loadRobots(origin: string, signal?: AbortSignal): Promise<RobotsFetchResult> {
  try {
    const response = await fetch(`${origin}/robots.txt`, {
      headers: { "user-agent": UA },
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(5000)]) : AbortSignal.timeout(5000),
    });
    if (response.status === 404) return { text: "", status: 404, disallowAll: false };
    if (!response.ok) {
      return { text: "", status: response.status, disallowAll: response.status >= 500 || response.status === 429 };
    }
    return { text: await response.text(), status: response.status, disallowAll: false };
  } catch {
    return { text: "", status: 0, disallowAll: true };
  }
}

/** 从 robots.txt 取 Crawl-delay（秒）：只在匹配 UA 的组里找。 */
function robotsCrawlDelay(robots: string): number | undefined {
  let applies = false;
  let delay: number | undefined;
  for (const raw of robots.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, "").trim();
    if (!line) continue;
    const idx = line.indexOf(":");
    if (idx < 0) continue;
    const key = line.slice(0, idx).trim().toLowerCase();
    const value = line.slice(idx + 1).trim();
    if (key === "user-agent") {
      applies = value === "*" || UA.toLowerCase().includes(value.toLowerCase());
      continue;
    }
    if (!applies) continue;
    if (key === "crawl-delay") {
      const sec = Number(value);
      if (Number.isFinite(sec) && sec > 0) delay = Math.max(delay ?? 0, sec);
    }
  }
  return delay;
}

/** 简单 CSS 选择器：tag / #id / .class / tag.class / [attr=value]；取第一个匹配元素。 */
function selectByCss(html: string, selector: string, attr?: string): string | null {
  const token = selector.trim().split(/\s+/).pop() ?? selector.trim();
  if (!token) return null;
  const head = /^([a-zA-Z0-9*:-]*)(.*)$/.exec(token);
  const tag = (head?.[1] ?? "").replace("*", "") || "[a-zA-Z][a-zA-Z0-9:-]*";
  const rest = head?.[2] ?? "";
  const id = /#([\w-]+)/.exec(rest)?.[1];
  const classes = [...rest.matchAll(/\.([\w-]+)/g)].map((m) => m[1]!);
  const attrsRequirement = /\[([\w:-]+)(?:\s*=\s*["']?([^"'\]]*)["']?)?\]/.exec(rest);

  const re = new RegExp(`<(${tag})\\b([^>]*)>([\\s\\S]*?)<\\/\\1>`, "gi");
  let match: RegExpExecArray | null;
  while ((match = re.exec(html)) !== null && match[0].length > 0) {
    const attrs = match[2] ?? "";
    if (id) {
      if (!new RegExp(`\\bid\\s*=\\s*["']${id}["']`, "i").test(attrs)) continue;
    }
    if (classes.length > 0) {
      const classValue = /\bclass\s*=\s*["']([^"']*)["']/i.exec(attrs)?.[1] ?? "";
      const classTokens = classValue.split(/\s+/);
      if (!classes.every((cls) => classTokens.includes(cls))) continue;
    }
    if (attrsRequirement) {
      const attrRe = new RegExp(`\\b${attrsRequirement[1]}\\s*=\\s*["']([^"']*)["']`, "i");
      const found = attrRe.exec(attrs)?.[1];
      if (attrsRequirement[2] !== undefined) {
        if (found !== attrsRequirement[2]) continue;
      } else if (found === undefined) continue;
    }
    if (attr) {
      const value = new RegExp(`\\b${attr}\\s*=\\s*["']([^"']*)["']`, "i").exec(attrs)?.[1];
      return value !== undefined ? stripTagsLite(value) : null;
    }
    return stripTagsLite(match[3] ?? "");
  }
  return null;
}

/** 抽取 <script type="application/ld+json"> 里的 JSON-LD（最多 20 个）。 */
function extractJsonLd(html: string): unknown[] {
  const out: unknown[] = [];
  const re = /<script[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(html)) !== null && out.length < 20) {
    try {
      out.push(JSON.parse((match[1] ?? "").trim()));
    } catch {
      // 坏的 JSON-LD 跳过
    }
  }
  return out;
}
function stripTagsLite(s: string): string {
  return s
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, code: string) => String.fromCodePoint(Number(code)))
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * 极简 HTML → Markdown（无依赖）：
 * 标题 `#`、链接 `[text](url)`、列表 `-`、表格单元格 ` | `、段落换行。
 * 用于给每页保存 LLM-ready 的全文（JSONL 记录里只留 excerpt + 指针）。
 */
export function htmlToMarkdown(html: string): string {
  let doc = html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|noscript|svg|template)[\s\S]*?<\/\1>/gi, " ");
  const title = stripTagsLite(/<title[^>]*>([\s\S]*?)<\/title>/i.exec(doc)?.[1] ?? "");

  for (let level = 1; level <= 6; level += 1) {
    const re = new RegExp(`<h${level}[^>]*>([\\s\\S]*?)</h${level}>`, "gi");
    doc = doc.replace(re, (_m, inner: string) => `\n\n${"#".repeat(level)} ${stripTagsLite(inner)}\n\n`);
  }
  doc = doc.replace(
    /<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi,
    (match, href: string, inner: string) => {
      const url = /^(https?:|mailto:)/i.test(href) ? href : "";
      const label = stripTagsLite(inner) || url;
      return url ? `[${label}](${url})` : label || match;
    },
  );
  doc = doc
    .replace(/<li\b[^>]*>/gi, "\n- ")
    .replace(/<\/li>/gi, "\n")
    .replace(/<\/?(?:td|th)[^>]*>/gi, " | ")
    .replace(/<\/tr>/gi, "\n")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(?:p|div|section|article|tr|h[1-6]|blockquote|pre)>/gi, "\n")
    .replace(/<[^>]+>/g, " ");

  doc = stripTagsLite(doc).replace(/\| \|/g, " | ").replace(/\n{3,}/g, "\n\n").trim();
  return title ? `# ${title}\n\n${doc}` : doc;
}
export interface CrawlJob {
  seed: string;
  allowHosts?: string[];
  maxPages?: number;
  maxDepth?: number;
  rateLimitMs?: number;
  /** 只把标题/正文命中该词的页面写入结果（仍会访问页面并跟随链接）。 */
  match?: string;
  /** 结果 JSONL 路径（相对工作区），默认 crawl/<host>.jsonl。 */
  output?: string;
  /** false 表示丢弃旧断点重新开始；默认续爬。 */
  resume?: boolean;
  /** 重新检查已访问页面（找新增链接）；结果按 URL 去重，不会重复写入。 */
  refresh?: boolean;
  /** 并发抓取数（默认 1；上限 4）。同域仍按 rate_limit_ms 限速。 */
  concurrency?: number;
  /** 自定义字段抽取：{ 字段名: { pattern, group?, flags? } }，对页面 HTML 做正则匹配。 */
  fields?: Record<string, FieldSpec>;
  /** 用真实浏览器（本机 Edge/Chrome 无头）渲染页面后再取 DOM（JS 站点用）。默认 false。 */
  render?: boolean;
  /** render 时的 JS 等待毫秒数（默认 6000，1s–20s）。 */
  waitMs?: number;
  /** 只跟进 URL 匹配任意一条正则（不区分大小写）的链接；（可选） */
  include?: string[];
  /** 排除 URL 匹配任意一条正则的链接；（可选） */
  exclude?: string[];
  /** 额外从 sitemap.xml 发现 URL（默认 false；会同时读 robots.txt 的 Sitemap: 行）。 */
  sitemap?: boolean;
  /** 429/5xx/网络错误的重试次数（默认 2，上限 5）。 */
  maxRetries?: number;
  /** 重试退避基数（毫秒，指数退避 1x/2x/4x…；默认 500）。 */
  retryBaseMs?: number;
  /** 把页面里的 JSON-LD（script type=application/ld+json）解析后放进记录 jsonLd 字段。 */
  jsonld?: boolean;
  /** 额外请求头（如 Cookie / Authorization）；注意不要把密钥写进日志。 */
  headers?: Record<string, string>;
  /** 同一次运行内保留 cookie（Set-Cookie → 后续请求 Cookie），默认 false。 */
  cookies?: boolean;
}

export interface FieldSpec {
  /** 正则抽取（对页面 HTML） */
  pattern?: string;
  group?: number;
  flags?: string;
  /** 简单 CSS 选择器（tag / #id / .class / tag.class / [attr] / 尾段 token），取第一个匹配元素的文本 */
  selector?: string;
  /** 配合 selector：取该元素的属性值（如 href / src） */
  attr?: string;
}

export async function runCrawl(
  job: CrawlJob,
  ctx: { workspace: string; signal?: AbortSignal; onLog?: (line: string) => void },
): Promise<CrawlSummary> {
  const seedUrl = new URL(job.seed);
  const loopback = isLoopback(seedUrl);
  if (seedUrl.protocol !== "https:" && !(seedUrl.protocol === "http:" && loopback)) {
    throw new Error("crawl_site 只抓 https（本机回环地址除外）：明文 HTTP 会被平台代理拦截");
  }
  const allowHosts = job.allowHosts ?? [];
  const maxPages = Math.min(HARD_MAX_PAGES, Math.max(1, Number(job.maxPages ?? DEFAULT_MAX_PAGES) || DEFAULT_MAX_PAGES));
  const maxDepth = Math.max(0, Number(job.maxDepth ?? DEFAULT_MAX_DEPTH) || DEFAULT_MAX_DEPTH);
  const rateLimitMs = Math.max(0, Number(job.rateLimitMs ?? DEFAULT_RATE_LIMIT_MS) || 0);
  const match = (job.match ?? "").trim().toLowerCase();
  const concurrency = Math.min(4, Math.max(1, Math.floor(Number(job.concurrency ?? 1) || 1)));
  const render = job.render === true;
  const waitMs = Math.min(20_000, Math.max(1000, Number(job.waitMs ?? 6000) || 6000));
  const include = (job.include ?? []).filter((pattern) => typeof pattern === "string");
  const exclude = (job.exclude ?? []).filter((pattern) => typeof pattern === "string");
  const maxRetries = Math.max(0, Math.min(5, Math.floor(Number(job.maxRetries ?? 2))));
  const retryBaseMs = Math.max(0, Number(job.retryBaseMs ?? 500) || 0);

  const { outputAbs, stateAbs, outputRel } = pathsFor(ctx.workspace, seedUrl.hostname, job.output);
  const pagesDir = outputAbs.endsWith(".jsonl") ? `${outputAbs.slice(0, -6)}.pages` : `${outputAbs}.pages`;

  let state: CrawlState = {
    version: 1,
    seed: seedUrl.toString(),
    visited: [],
    pending: [{ url: seedUrl.toString(), depth: 0 }],
    fetched: 0,
    skipped: 0,
    failed: 0,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  const resume = job.resume !== false;
  const refresh = job.refresh === true;
  if (resume) {
    try {
      const saved = JSON.parse(await readFile(stateAbs, "utf8")) as CrawlState;
      if (saved && saved.version === 1 && saved.seed === seedUrl.toString() && Array.isArray(saved.pending)) {
        state = saved;
      }
    } catch {
      // 没有可用的断点 → 从头开始
    }
  } else {
    await writeFile(outputAbs, "", "utf8").catch(() => {});
  }

  const visited = new Set(state.visited);
  const outputSeen = new Set<string>();
  const contentHashes = new Set<string>();
  const existingHash = new Map<string, string>();
  try {
    const existing = await readFile(outputAbs, "utf8");
    for (const line of existing.split("\n")) {
      if (!line.trim()) continue;
      try {
        const record = JSON.parse(line) as { url?: string; contentHash?: string };
        if (record.url) outputSeen.add(record.url);
        if (record.url && record.contentHash) existingHash.set(record.url, record.contentHash);
        if (record.contentHash) contentHashes.add(record.contentHash);
      } catch {
        // 忽略坏行
      }
    }
  } catch {
    // 还没有结果文件
  }
  // refresh：把已访问页面重新放回队列（标 refetch，允许重抓）
  if (refresh && resume) {
    for (const value of visited) {
      if (state.pending.some((item) => item.url === value)) continue;
      state.pending.push({ url: value, depth: state.depths?.[value] ?? 0, refetch: true });
    }
  }
  const cacheAbs = `${outputAbs}.cache.json`;
  type HttpCacheEntry = { etag?: string; lastModified?: string };
  let httpCache: Record<string, HttpCacheEntry> = {};
  try {
    httpCache = JSON.parse(await readFile(cacheAbs, "utf8")) as Record<string, HttpCacheEntry>;
  } catch {
    // 没有缓存文件
  }
  const cookieJar = new Map<string, Map<string, string>>();
  const extraHeaders = job.headers && typeof job.headers === "object" ? job.headers : {};
  const useCookies = job.cookies === true;
  const robotsByOrigin = new Map<string, RobotsFetchResult>();
  const nextAllowedByHost = new Map<string, number>();
  let fetchedThisRun = 0;
  let matched = 0;
  let skippedThisRun = 0;
  let failedThisRun = 0;
  let notModifiedThisRun = 0;
  let changedThisRun = 0;

  // sitemap 发现：把 /sitemap.xml（及 robots 里的 Sitemap: 行）里的 URL 加入队列
  if (job.sitemap === true) {
    const seedRobots = await loadRobots(seedUrl.origin, ctx.signal);
    robotsByOrigin.set(seedUrl.origin, seedRobots);
    const declared = [...seedRobots.text.matchAll(/^\s*sitemap:\s*(\S+)/gim)].map((m) => m[1] ?? "");
    const discovered = await loadSitemapUrls(seedUrl.origin, declared.filter(Boolean), ctx.signal);
    for (const found of discovered) {
      if (visited.has(found) || state.pending.some((item) => item.url === found)) continue;
      let foundUrl: URL;
      try {
        foundUrl = new URL(found);
      } catch {
        continue;
      }
      if (!/^https?:$/i.test(foundUrl.protocol)) continue;
      if (!hostAllowed(foundUrl, allowHosts, seedUrl.hostname)) continue;
      if (!passUrlFilters(found, include, exclude)) continue;
      state.pending.push({ url: found, depth: 1 });
    }
  }

  await mkdir(dirname(outputAbs), { recursive: true });
  await mkdir(dirname(stateAbs), { recursive: true });
  await mkdir(pagesDir, { recursive: true });

  const saveState = async () => {
    state.visited = [...visited];
    state.updatedAt = new Date().toISOString();
    await writeFile(stateAbs, JSON.stringify(state, null, 2), "utf8").catch(() => {});
  };

  /** 同域限速闸门：同步预约下一次可发出的时间，并发下也能保证最小间隔。 */
  const rateGate = async (host: string, extraDelayMs = 0): Promise<void> => {
    const delay = Math.max(rateLimitMs, extraDelayMs);
    const now = Date.now();
    const allowedAt = Math.max(now, nextAllowedByHost.get(host) ?? 0);
    nextAllowedByHost.set(host, allowedAt + delay);
    if (allowedAt > now) await sleep(allowedAt - now);
  };

  type PendingItem = { url: string; depth: number; refetch?: boolean };

  const processNext = async (next: PendingItem): Promise<void> => {
    const value = next.url;
    if (visited.has(value) && !next.refetch) return;
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      return;
    }
    if (next.depth > maxDepth) {
      skippedThisRun += 1;
      state.skipped += 1;
      return;
    }
    if (!hostAllowed(url, allowHosts, seedUrl.hostname)) {
      skippedThisRun += 1;
      state.skipped += 1;
      return;
    }
    if (url.protocol === "http:" && !isLoopback(url)) {
      skippedThisRun += 1;
      state.skipped += 1;
      visited.add(value);
      return;
    }

    // robots.txt（每 origin 只取一次）
    if (!robotsByOrigin.has(url.origin)) {
      robotsByOrigin.set(url.origin, await loadRobots(url.origin, ctx.signal));
    }
    const robots = robotsByOrigin.get(url.origin)!;
    if (robots.disallowAll) {
      skippedThisRun += 1;
      state.skipped += 1;
      visited.add(value);
      ctx.onLog?.(`[crawl] robots.txt 返回 ${robots.status || "网络错误"}，保守跳过：${value}`);
      return;
    }
    if (!robotsAllows(robots.text, url)) {
      skippedThisRun += 1;
      state.skipped += 1;
      visited.add(value);
      ctx.onLog?.(`[crawl] robots 禁止：${value}`);
      return;
    }

    // 同域限速：rate_limit_ms 与 robots 的 Crawl-delay 取较大者
    await rateGate(url.hostname, (robotsCrawlDelay(robots.text) ?? 0) * 1000);

    try {
      let html: string;
      let finalUrl = value;
      if (render) {
        // JS 渲染路径：真实浏览器（本机 Edge/Chrome 无头）打开后再取 DOM
        html = await renderHtml(value, waitMs, ctx.signal);
        visited.add(value);
        state.depths = state.depths ?? {};
        state.depths[value] = next.depth;
      } else {
        let response: Response | undefined;
        let lastError: unknown;
        for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
          try {
            const timeout = AbortSignal.timeout(20_000);
            const composed = ctx.signal ? AbortSignal.any([ctx.signal, timeout]) : timeout;
            const headers: Record<string, string> = {
              "user-agent": UA,
              accept: "text/html,application/xhtml+xml",
            };
            for (const [name, value] of Object.entries(extraHeaders)) headers[name.toLowerCase()] = String(value);
            if (useCookies) {
              const jar = cookieJar.get(url.hostname);
              if (jar && jar.size > 0) headers.cookie = [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
            }
            const cached = httpCache[value];
            if (cached?.etag) headers["if-none-match"] = cached.etag;
            if (cached?.lastModified) headers["if-modified-since"] = cached.lastModified;
            response = await fetch(url, { headers, signal: composed, redirect: "follow" });
            if (response.ok || response.status === 304) break;
            if (!(response.status === 429 || response.status >= 500) || attempt === maxRetries) break;
            ctx.onLog?.(`[crawl] HTTP ${response.status}，重试 ${attempt + 1}/${maxRetries}：${value}`);
          } catch (error) {
            lastError = error;
            response = undefined;
            if (attempt === maxRetries) throw error;
            ctx.onLog?.(`[crawl] 网络错误，重试 ${attempt + 1}/${maxRetries}：${value}`);
          }
          await sleep(retryBaseMs * 2 ** attempt);
        }
        visited.add(value);
        state.depths = state.depths ?? {};
        state.depths[value] = next.depth;
        if (response?.status === 304) {
          notModifiedThisRun += 1;
          ctx.onLog?.(`[crawl] 304 未变更：${value}`);
          return;
        }
        if (!response || !response.ok) {
          failedThisRun += 1;
          state.failed += 1;
          ctx.onLog?.(
            `[crawl] HTTP ${response?.status ?? "?"}：${value}${lastError ? `（${(lastError as Error).message}）` : ""}`,
          );
          return;
        }
        const etag = response.headers.get("etag");
        const lastModified = response.headers.get("last-modified");
        httpCache[value] = { ...(etag ? { etag } : {}), ...(lastModified ? { lastModified } : {}) };
        if (useCookies) {
          const setCookies = (response.headers as unknown as { getSetCookie?: () => string[] }).getSetCookie?.() ?? [];
          const jar = cookieJar.get(url.hostname) ?? new Map<string, string>();
          for (const raw of setCookies) {
            const pair = raw.split(";")[0] ?? "";
            const eq = pair.indexOf("=");
            if (eq > 0) jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
          }
          if (jar.size > 0) cookieJar.set(url.hostname, jar);
        }
        const buffer = Buffer.from(await response.arrayBuffer());
        const decoded = decodeHtml(buffer, response.headers.get("content-type") ?? "");
        html = decoded.html;
        finalUrl = response.url || value;
      }

      const { title, text } = htmlToText(html);
      const contentHash = createHash("sha1").update(text).digest("hex");
      const hits = !match || `${title}\n${text}`.toLowerCase().includes(match);
      if (hits) {
        matched += 1;
        // 刷新时内容变了 → 也要写新记录（不是只看 URL 是否见过）
        const previousHash = existingHash.get(value);
        const changed = previousHash !== undefined && previousHash !== contentHash;
        if ((!outputSeen.has(value) || changed) && !contentHashes.has(contentHash)) {
          outputSeen.add(value);
          contentHashes.add(contentHash);
          existingHash.set(value, contentHash);
          if (changed) changedThisRun += 1;
          // 完整 Markdown 全文落到 pages 目录；JSONL 记录里留 excerpt + 指针
          const markdown = htmlToMarkdown(html);
          const mdName = `${createHash("sha1").update(value).digest("hex").slice(0, 16)}.md`;
          const mdPath = join(pagesDir, mdName);
          await writeFile(mdPath, markdown, "utf8").catch(() => {});
          const record: Record<string, unknown> = {
            url: value,
            depth: next.depth,
            title,
            chars: text.length,
            excerpt: text.slice(0, 400),
            markdownFile: relative(ctx.workspace, mdPath).replace(/\\/g, "/"),
            markdownChars: markdown.length,
            contentHash,
            ...(changed ? { changed: true } : {}),
            fetchedAt: new Date().toISOString(),
          };
          // 自定义字段抽取（schema）：每个字段对页面 HTML 做一条正则
          if (job.fields && Object.keys(job.fields).length > 0) {
            const fields: Record<string, string | null> = {};
            for (const [name, spec] of Object.entries(job.fields)) {
              try {
                if (spec.selector) {
                  fields[name] = selectByCss(html, spec.selector, spec.attr);
                } else if (spec.pattern) {
                  const matchField = new RegExp(spec.pattern, spec.flags ?? "").exec(html);
                  const captured = matchField?.[spec.group ?? 1];
                  fields[name] = captured !== undefined ? String(captured).trim() : null;
                } else {
                  fields[name] = null;
                }
              } catch {
                fields[name] = null;
              }
            }
            record.fields = fields;
          }
          if (job.jsonld) {
            const ld = extractJsonLd(html);
            if (ld.length > 0) record.jsonLd = ld;
          }
          await appendFile(outputAbs, `${JSON.stringify(record)}\n`, "utf8");
        }
      }
      fetchedThisRun += 1;
      state.fetched += 1;

      if (next.depth < maxDepth) {
        for (const link of extractLinks(html, finalUrl)) {
          if (visited.has(link)) continue;
          if (state.pending.some((item) => item.url === link)) continue;
          let linkUrl: URL;
          try {
            linkUrl = new URL(link);
          } catch {
            continue;
          }
          if (!hostAllowed(linkUrl, allowHosts, seedUrl.hostname)) continue;
          if (!passUrlFilters(link, include, exclude)) continue;
          state.pending.push({ url: link, depth: next.depth + 1 });
        }
      }    } catch (error) {
      failedThisRun += 1;
      state.failed += 1;
      visited.add(value);
      ctx.onLog?.(`[crawl] 失败：${value}（${(error as Error).message}）`);
    }
  };

  // 分批并发：每批最多 concurrency 个；批内同域仍受 rateGate 限速
  let claimed = 0;
  while (claimed < maxPages && state.pending.length > 0) {
    const batch: PendingItem[] = [];
    while (batch.length < concurrency && state.pending.length > 0 && claimed < maxPages) {
      batch.push(state.pending.shift()!);
      claimed += 1;
    }
    await Promise.all(batch.map((next) => processNext(next)));
    await saveState();
  }
  await saveState();
  await writeFile(cacheAbs, JSON.stringify(httpCache), "utf8").catch(() => {});
  return {
    fetched: fetchedThisRun,
    matched,
    skipped: skippedThisRun,
    failed: failedThisRun,
    notModified: notModifiedThisRun,
    changed: changedThisRun,
    pending: state.pending.length,
    output: outputRel,
    state: relative(ctx.workspace, stateAbs).replace(/\\/g, "/"),
  };
}

export const crawlSiteTool: Tool = {
  /** 一个任务可能抓 10 页以上，每页 1–2 秒，给足时间。 */
  timeoutMs: 120_000,
  schema: {
    name: "crawl_site",
    description:
      "按任务配置批量爬取一个站点：从种子页开始按广度优先跟随站内链接，遵守 robots.txt、按域名限速、按 URL 去重；" +
      "结果按 JSONL 追加落盘，每页完整 Markdown 全文另存到 <output>.pages/*.md（记录里有 markdownFile 指针）；" +
      "队列/已访问/已抓进度存检查点——再次调用会从断点续爬，只抓新增页面（增量）。" +
      "render=true 时用真实浏览器（本机 Edge/Chrome 无头）渲染后再取 DOM，JS 渲染的站点用。" +
      "支持 include/exclude URL 过滤、sitemap 发现、429/5xx 重试退避、ETag 条件请求缓存与内容哈希去重。" +
      "需要批量抓取栏目、公告列表或整站多个页面时用它，而不是一页一页 fetch_page。",
    parameters: {
      type: "object",
      properties: {
        seed: { type: "string", description: "起始 URL（https；本机回环地址允许 http）" },
        allow_hosts: { type: "array", items: { type: "string" }, description: "允许抓取的域名；默认只抓种子同域" },
        max_pages: { type: "number", description: `本次最多新抓多少页，默认 ${DEFAULT_MAX_PAGES}，上限 ${HARD_MAX_PAGES}` },
        max_depth: { type: "number", description: `跟随链接的最大深度，默认 ${DEFAULT_MAX_DEPTH}` },
        rate_limit_ms: { type: "number", description: `同域名两次请求的最小间隔（毫秒），默认 ${DEFAULT_RATE_LIMIT_MS}` },
        match: { type: "string", description: "只把标题或正文含此关键词的页面写入结果（仍会访问并继续跟随链接）" },
        output: { type: "string", description: "结果 JSONL 路径（相对工作区）；默认 crawl/<host>.jsonl，检查点保存在同路径 .state.json" },
        resume: { type: "boolean", description: "默认 true：沿用已有检查点续爬；false 表示丢弃旧断点从头开始" },
        refresh: { type: "boolean", description: "默认 false。true 时重新检查已访问页面找新增链接（结果按 URL 去重），用于增量更新" },
        concurrency: { type: "number", description: "并发抓取数，默认 1，上限 4；同域仍按 rate_limit_ms 限速" },
        render: { type: "boolean", description: "默认 false。true 用真实浏览器（本机 Edge/Chrome 无头）渲染后再取 DOM——JS 渲染的站点用" },
        wait_ms: { type: "number", description: "render=true 时的 JS 等待毫秒数，默认 6000，范围 1000–20000" },
        include: { type: "array", items: { type: "string" }, description: "只跟进 URL 匹配这些正则（任一）的链接" },
        exclude: { type: "array", items: { type: "string" }, description: "排除 URL 匹配这些正则（任一）的链接" },
        sitemap: { type: "boolean", description: "true 时从 /sitemap.xml（含 robots 里的 Sitemap: 行、sitemap index）发现 URL 并加入队列" },
        max_retries: { type: "number", description: "429/5xx/网络错误的重试次数，默认 2，上限 5" },
        retry_base_ms: { type: "number", description: "重试退避基数（毫秒，指数退避），默认 500" },
        fields: {
          type: "object",
          description: "可选：自定义字段抽取，{字段名:{pattern?:正则, selector?:简单CSS选择器, attr?:取属性, group?, flags?}}，写入记录的 fields 对象（selector 支持 tag/#id/.class/tag.class/[attr]）",
          additionalProperties: {
            type: "object",
            properties: {
              pattern: { type: "string" },
              selector: { type: "string" },
              attr: { type: "string" },
              group: { type: "number" },
              flags: { type: "string" },
            },
          },
        },
        jsonld: { type: "boolean", description: "true 时把页面的 JSON-LD (application/ld+json) 解析后放进记录 jsonLd 字段" },
        headers: { type: "object", description: "额外请求头（如 Cookie/Authorization）；键值都应是字符串" },
        cookies: { type: "boolean", description: "true 时同一次运行内保留 Set-Cookie 并随后续请求发送" },
      },
      required: ["seed"],
      additionalProperties: false,
    },
  },

  async run(args, ctx): Promise<ToolResult> {
    const seed = String(args.seed ?? "").trim();
    if (!seed) return { ok: false, content: "seed 不能为空" };
    const allowHosts = Array.isArray(args.allow_hosts)
      ? args.allow_hosts.filter((item): item is string => typeof item === "string")
      : [];
    try {
      const summary = await runCrawl(
        {
          seed,
          ...(allowHosts.length > 0 ? { allowHosts } : {}),
          ...(typeof args.max_pages === "number" ? { maxPages: args.max_pages } : {}),
          ...(typeof args.max_depth === "number" ? { maxDepth: args.max_depth } : {}),
          ...(typeof args.rate_limit_ms === "number" ? { rateLimitMs: args.rate_limit_ms } : {}),
          ...(typeof args.match === "string" ? { match: args.match } : {}),
          ...(typeof args.output === "string" ? { output: args.output } : {}),
          ...(typeof args.resume === "boolean" ? { resume: args.resume } : {}),
          ...(typeof args.refresh === "boolean" ? { refresh: args.refresh } : {}),
          ...(typeof args.concurrency === "number" ? { concurrency: args.concurrency } : {}),
          ...(typeof args.render === "boolean" ? { render: args.render } : {}),
          ...(typeof args.wait_ms === "number" ? { waitMs: args.wait_ms } : {}),
          ...(Array.isArray(args.include) ? { include: args.include.filter((x): x is string => typeof x === "string") } : {}),
          ...(Array.isArray(args.exclude) ? { exclude: args.exclude.filter((x): x is string => typeof x === "string") } : {}),
          ...(typeof args.sitemap === "boolean" ? { sitemap: args.sitemap } : {}),
          ...(typeof args.max_retries === "number" ? { maxRetries: args.max_retries } : {}),
          ...(typeof args.retry_base_ms === "number" ? { retryBaseMs: args.retry_base_ms } : {}),
          ...(args.fields && typeof args.fields === "object" ? { fields: args.fields as Record<string, FieldSpec> } : {}),
          ...(typeof args.jsonld === "boolean" ? { jsonld: args.jsonld } : {}),
          ...(typeof args.cookies === "boolean" ? { cookies: args.cookies } : {}),
          ...(args.headers && typeof args.headers === "object"
            ? { headers: args.headers as Record<string, string> }
            : {}),
        },
        { workspace: ctx.workspace, ...(ctx.signal ? { signal: ctx.signal } : {}) },
      );
      const lines = [
        `本次新抓 ${summary.fetched} 页（命中关键词写入 ${summary.matched} 页）；未变更 ${summary.notModified} 页；内容变更 ${summary.changed} 页；跳过 ${summary.skipped} 页，失败 ${summary.failed} 页；队列剩余 ${summary.pending} 页。`,
        `结果文件：${summary.output}（检查点：${summary.state}）`,
      ];
      if (summary.pending > 0) lines.push("还有未抓页面：再调用一次 crawl_site（同参数）会从检查点继续。");
      return { ok: true, content: lines.join("\n"), meta: { ...summary } };
    } catch (error) {
      return { ok: false, content: `crawl_site 失败：${(error as Error).message}` };
    }
  },
};

/** 读取某个爬取任务的检查点与进度（crawl_status 用）。 */
export async function readCrawlStatus(
  workspace: string,
  options: { seed?: string; output?: string },
): Promise<{ found: boolean; state?: CrawlState; outputRel?: string; stateRel?: string }> {
  let outputAbs: string;
  if (options.output && options.output.trim()) {
    outputAbs = resolve(workspace, options.output.trim());
    if (relative(workspace, outputAbs).startsWith("..")) return { found: false };
  } else if (options.seed && options.seed.trim()) {
    let host = "";
    try {
      host = new URL(options.seed).hostname;
    } catch {
      return { found: false };
    }
    outputAbs = pathsFor(workspace, host).outputAbs;
  } else {
    return { found: false };
  }
  const stateAbs = `${outputAbs}.state.json`;
  try {
    const state = JSON.parse(await readFile(stateAbs, "utf8")) as CrawlState;
    if (!state || state.version !== 1) return { found: false };
    return {
      found: true,
      state,
      outputRel: relative(workspace, outputAbs).replace(/\\/g, "/"),
      stateRel: relative(workspace, stateAbs).replace(/\\/g, "/"),
    };
  } catch {
    return { found: false };
  }
}

export const crawlStatusTool: Tool = {
  schema: {
    name: "crawl_status",
    description:
      "查看一个 crawl_site 爬取任务的进度：已访问多少页、队列还剩多少、已写入多少结果、最近更新时间；" +
      "传入 seed 或 output（结果 JSONL 路径）定位任务。不抓取任何页面，只读检查点。",
    parameters: {
      type: "object",
      properties: {
        seed: { type: "string", description: "crawl_site 用过的种子 URL（与 output 二选一）" },
        output: { type: "string", description: "crawl_site 用过的 output 路径（相对工作区；与 seed 二选一）" },
      },
      additionalProperties: false,
    },
  },
  async run(args, ctx): Promise<ToolResult> {
    const seed = typeof args.seed === "string" ? args.seed.trim() : "";
    const output = typeof args.output === "string" ? args.output.trim() : "";
    if (!seed && !output) return { ok: false, content: "需要 seed 或 output 来定位爬取任务" };
    const status = await readCrawlStatus(ctx.workspace, {
      ...(seed ? { seed } : {}),
      ...(output ? { output } : {}),
    });
    if (!status.found || !status.state) {
      return { ok: false, content: "没有找到该任务的检查点：可能还没用 crawl_site 抓过，或 output 路径不对。" };
    }
    const state = status.state;
    const pendingSample = state.pending.slice(0, 5).map((item) => `  - ${item.url}（depth ${item.depth}）`);
    return {
      ok: true,
      content: [
        `种子：${state.seed}`,
        `已抓取 ${state.fetched} 页｜跳过 ${state.skipped}｜失败 ${state.failed}｜队列剩余 ${state.pending.length} 页（visited ${state.visited.length}）`,
        ...(pendingSample.length > 0 ? ["队列里的前几项：", ...pendingSample] : []),
        `结果文件：${status.outputRel}（检查点：${status.stateRel}）`,
        `更新时间：${state.updatedAt}`,
        state.pending.length > 0 ? "还有队列未完成：再用同参数调用 crawl_site 即可续爬。" : "队列已清空。",
      ].join("\n"),
      meta: {
        visited: state.visited.length,
        pending: state.pending.length,
        fetched: state.fetched,
        skipped: state.skipped,
        failed: state.failed,
        output: status.outputRel,
      },
    };
  },
};
