/**
 * core/tools/web-search.ts —— 多后端联网搜索工具。
 *
 * 支持三个搜索后端（search backend）：
 *   - bing     : Bing 搜索（免 key）。优先走 RSS 输出（结构化、快、无 JS 渲染），
 *                失败再退回结果页抓取。这是跑分环境里唯一稳定可用的免费后端。
 *   - deepseek : DeepSeek 官方 Search API（POST /v1/tools/search，需 DEEPSEEK_TOOLS_API_KEY）
 *   - tavily   : Tavily Search API（需 TAVILY_API_KEY）
 *
 * 通过环境变量 SEARCH_BACKEND 选择默认后端，可选：
 *   bing | deepseek | tavily | fusion
 * fusion = 同时调用所有「可用」后端（有 key 的 + 无需 key 的），
 *          按 URL 去重后合并结果，实现多 search backend 融合。
 * 模型每次调用也可传 backend 参数覆盖默认值。
 */
import type { Tool, ToolResult } from "../types";

/** 统一后的搜索结果结构：无论哪个后端都归一化成这个形状。 */
interface SearchHit {
  title: string;
  url: string;
  snippet: string;
  content?: string;
  date?: string;
  site_name?: string;
  backend: string;
}

type BackendName = "bing" | "so" | "deepseek" | "tavily" | "serper";

const DEEPSEEK_SEARCH_URL = "https://api.deepseek.com/v1/tools/search";
const TAVILY_SEARCH_URL = "https://api.tavily.com/search";
const SERPER_SEARCH_URL = "https://google.serper.dev/search";
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";
/** 单个后端自己的超时：fusion 并发时，一个慢后端不该拖垮整次检索。 */
const BACKEND_TIMEOUT_MS = 12_000;

function decodeEntities(s: string): string {
  return s
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, code: string) => String.fromCodePoint(Number.parseInt(code, 16)))
    .replace(/&#(\d+);/g, (_, code: string) => String.fromCodePoint(Number(code)))
    .replace(/&amp;/g, "&");
}

function stripTags(s: string): string {
  return decodeEntities(s.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
}

function untagCdata(s: string): string {
  return s.replace(/^<!\[CDATA\[/, "").replace(/\]\]>$/, "");
}

/** 后端 1a：Bing RSS。结构化、无需 key、比抓 HTML 稳定得多。 */
async function searchBingRss(query: string, count: number, signal: AbortSignal): Promise<SearchHit[]> {
  const responses: string[] = [];
  for (const host of ["https://www.bing.com", "https://cn.bing.com"]) {
    const url = `${host}/search?q=${encodeURIComponent(query)}&format=rss&count=${Math.max(10, count)}`;
    const response = await fetch(url, {
      headers: { "user-agent": UA, "accept-language": "zh-CN,zh;q=0.9,en;q=0.8" },
      signal,
      redirect: "follow",
    });
    if (!response.ok) continue;
    const body = await response.text();
    if (!/<item>/.test(body)) continue;
    responses.push(body);
    break;
  }
  if (responses.length === 0) return [];

  const hits: SearchHit[] = [];
  for (const block of responses[0]!.match(/<item>[\s\S]*?<\/item>/g) ?? []) {
    const title = stripTags(/<title>([\s\S]*?)<\/title>/.exec(block)?.[1] ?? "");
    const linkRaw = untagCdata(/<link>([\s\S]*?)<\/link>/.exec(block)?.[1] ?? "").trim();
    const description = stripTags(/<description>([\s\S]*?)<\/description>/.exec(block)?.[1] ?? "");
    const pubDate = stripTags(/<pubDate>([\s\S]*?)<\/pubDate>/.exec(block)?.[1] ?? "");
    if (!linkRaw) continue;
    let url: string;
    try {
      url = new URL(linkRaw, "https://www.bing.com").toString();
    } catch {
      continue;
    }
    hits.push({
      title,
      url,
      snippet: description,
      ...(pubDate ? { date: pubDate } : {}),
      backend: "bing",
    });
    if (hits.length >= count) break;
  }
  return hits;
}

/** 后端 1b：Bing 结果页抓取（RSS 不可用时的退路）。 */
async function searchBingHtml(query: string, count: number, signal: AbortSignal): Promise<SearchHit[]> {
  const url = `https://www.bing.com/search?q=${encodeURIComponent(query)}&setlang=zh-cn&count=${Math.max(10, count)}`;
  const response = await fetch(url, { headers: { "user-agent": UA }, signal, redirect: "follow" });
  if (!response.ok) throw new Error(`Bing ${response.status}`);
  const html = await response.text();

  const hits: SearchHit[] = [];
  for (const block of html.match(/<li class="b_algo"[\s\S]*?<\/li>/g) ?? []) {
    const link = block.match(/<h2[^>]*>[\s\S]*?<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/);
    if (!link) continue;
    const para = block.match(/<p[^>]*>([\s\S]*?)<\/p>/);
    hits.push({
      title: stripTags(link[2] ?? ""),
      url: decodeEntities(link[1] ?? ""),
      snippet: para?.[1] ? stripTags(para[1]) : "",
      backend: "bing",
    });
    if (hits.length >= count) break;
  }
  return hits;
}

/** 后端 1：Bing，先 RSS 再 HTML。 */
async function searchBing(query: string, count: number, signal: AbortSignal): Promise<SearchHit[]> {
  const rss = await searchBingRss(query, count, signal);
  if (rss.length > 0) return rss;
  const html = await searchBingHtml(query, count, signal);
  // 过长查询偶尔空结果：退化成首个关键词重试一次
  if (html.length === 0 && query.includes(" ")) {
    return searchBing(query.split(" ")[0] ?? query, count, signal);
  }
  return html;
}

/** 后端：360 搜索（免 key 的 HTML 结果页）。Bing 不可用或结果太差时的免费兜底。 */
async function searchSo360(query: string, count: number, signal: AbortSignal): Promise<SearchHit[]> {
  const url = `https://www.so.com/s?q=${encodeURIComponent(query)}`;
  const response = await fetch(url, {
    headers: { "user-agent": UA, "accept-language": "zh-CN,zh;q=0.9,en;q=0.8" },
    signal,
    redirect: "follow",
  });
  if (!response.ok) throw new Error(`360 ${response.status}`);
  const html = await response.text();
  const hits: SearchHit[] = [];
  for (const block of html.match(/<li class="res-list[\s\S]*?<\/li>/g) ?? []) {
    const link = /<h3[^>]*>[\s\S]*?<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/.exec(block);
    if (!link) continue;
    // 360 的 href 是跳转链接；data-mdurl 才是真实目标地址
    const mdUrl = /data-mdurl="([^"]+)"/.exec(block)?.[1];
    const urlValue = decodeEntities(mdUrl ?? link[1] ?? "").trim();
    if (!/^https?:\/\//i.test(urlValue)) continue;
    const desc =
      /<p class="res-desc"[^>]*>([\s\S]*?)<\/p>/.exec(block)?.[1] ??
      /data-result-summary[^>]*>([\s\S]*?)<\/span>/.exec(block)?.[1] ??
      "";
    hits.push({
      title: stripTags(link[2] ?? ""),
      url: urlValue,
      snippet: stripTags(desc),
      backend: "so",
    });
    if (hits.length >= count) break;
  }
  return hits;
}

/** 后端 2：DeepSeek 官方 Search API */
async function searchDeepseek(query: string, count: number, signal: AbortSignal): Promise<SearchHit[]> {
  // 联网工具走 DeepSeek 官方接口，用独立的 tools key（可与对话模型 key 不同）
  const apiKey = process.env.DEEPSEEK_TOOLS_API_KEY ?? process.env.DEEPSEEK_API_KEY ?? "";
  if (!apiKey) throw new Error("缺少 DEEPSEEK_TOOLS_API_KEY");
  const response = await fetch(DEEPSEEK_SEARCH_URL, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({ query, count, need_content: true }),
    signal,
  });
  const raw = await response.text();
  if (!response.ok) throw new Error(`DeepSeek Search ${response.status}: ${raw.slice(0, 200)}`);
  const data = JSON.parse(raw) as { results?: Array<Record<string, unknown>> };
  return (data.results ?? []).map((r) => ({
    title: String(r.title ?? ""),
    url: String(r.url ?? ""),
    snippet: String(r.summary ?? r.snippet ?? ""),
    content: String(r.content ?? "") || undefined,
    date: typeof r.date === "string" ? r.date : undefined,
    site_name: typeof r.site_name === "string" ? r.site_name : undefined,
    backend: "deepseek",
  }));
}

/** 后端 3：Tavily Search API（需 TAVILY_API_KEY） */
async function searchTavily(query: string, count: number, signal: AbortSignal): Promise<SearchHit[]> {
  const apiKey = process.env.TAVILY_API_KEY ?? "";
  if (!apiKey) throw new Error("缺少 TAVILY_API_KEY");
  const response = await fetch(TAVILY_SEARCH_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ api_key: apiKey, query, max_results: count, search_depth: "basic" }),
    signal,
  });
  const raw = await response.text();
  if (!response.ok) throw new Error(`Tavily ${response.status}: ${raw.slice(0, 200)}`);
  const data = JSON.parse(raw) as { results?: Array<Record<string, unknown>> };
  return (data.results ?? []).map((r) => ({
    title: String(r.title ?? ""),
    url: String(r.url ?? ""),
    snippet: String(r.content ?? ""),
    backend: "tavily",
  }));
}

/** 后端 4：Serper（Google 结果；需 SERPER_API_KEY）。免费额度 2500 次，适合替 Tavily。 */
async function searchSerper(query: string, count: number, signal: AbortSignal): Promise<SearchHit[]> {
  const apiKey = process.env.SERPER_API_KEY ?? "";
  if (!apiKey) throw new Error("缺少 SERPER_API_KEY");
  const response = await fetch(SERPER_SEARCH_URL, {
    method: "POST",
    headers: { "content-type": "application/json", "X-API-KEY": apiKey },
    body: JSON.stringify({ q: query, num: Math.min(count, 10), gl: "cn", hl: "zh-cn" }),
    signal,
  });
  const raw = await response.text();
  if (!response.ok) throw new Error(`Serper ${response.status}: ${raw.slice(0, 200)}`);
  const data = JSON.parse(raw) as { organic?: Array<Record<string, unknown>> };
  return (data.organic ?? []).map((r) => ({
    title: String(r.title ?? ""),
    url: String(r.link ?? ""),
    snippet: String(r.snippet ?? ""),
    ...(typeof r.date === "string" ? { date: r.date } : {}),
    backend: "serper",
  }));
}

const BACKENDS: Record<BackendName, (q: string, n: number, s: AbortSignal) => Promise<SearchHit[]>> = {
  bing: searchBing,
  so: searchSo360,
  deepseek: searchDeepseek,
  tavily: searchTavily,
  serper: searchSerper,
};

/** 后端是否可用：bing 永远可用，其余看有没有 key。 */
function backendAvailable(name: BackendName): boolean {
  if (name === "bing") return true;
  if (name === "so") return true;
  if (name === "deepseek") return Boolean(process.env.DEEPSEEK_TOOLS_API_KEY ?? process.env.DEEPSEEK_API_KEY);
  if (name === "tavily") return Boolean(process.env.TAVILY_API_KEY);
  if (name === "serper") return Boolean(process.env.SERPER_API_KEY);
  return false;
}

/** 给单个后端套一层超时，避免并发时被最慢的那个拖住。 */
function withTimeout(signal: AbortSignal, ms: number): AbortSignal {
  return AbortSignal.any([signal, AbortSignal.timeout(ms)]);
}

/** fusion：并发跑所有可用后端，按 URL 去重合并，保留最先出现的来源标记。 */
async function searchFusion(
  query: string,
  count: number,
  signal: AbortSignal,
): Promise<{ hits: SearchHit[]; used: string[]; failed: string[] }> {
  // 可用环境变量 SEARCH_FUSION_EXCLUDE 排除某些后端（如 tavily 额度紧张时）。
  const excluded = new Set(
    (process.env.SEARCH_FUSION_EXCLUDE ?? "")
      .split(",")
      .map((name) => name.trim().toLowerCase())
      .filter(Boolean),
  );
  const names = (Object.keys(BACKENDS) as BackendName[]).filter(
    (name) => backendAvailable(name) && !excluded.has(name),
  );
  const settled = await Promise.allSettled(
    names.map((name) => BACKENDS[name](query, count, withTimeout(signal, BACKEND_TIMEOUT_MS))),
  );
  const hits: SearchHit[] = [];
  const seen = new Set<string>();
  const used: string[] = [];
  const failed: string[] = [];

  settled.forEach((result, i) => {
    const name = names[i]!;
    if (result.status === "fulfilled") {
      used.push(name);
      for (const hit of result.value) {
        const key = hit.url.replace(/[?#].*$/, "").replace(/\/$/, "").toLowerCase();
        if (!key || seen.has(key)) continue;
        seen.add(key);
        hits.push(hit);
      }
    } else {
      failed.push(`${name}: ${String(result.reason?.message ?? result.reason).slice(0, 120)}`);
    }
  });

  return { hits: hits.slice(0, count), used, failed };
}

/**
 * 给搜索结果标一个中性的来源等级，帮模型区分"官方/媒体/二手"。
 *
 * 只看 URL 的通用特征，不维护域名白名单，也不改变任何排序：
 *   [官方] 学校/政府域名，或能确认是个人账号页的路径
 *   [媒体] 新闻域名或新闻路径
 *   [二手] 百科、问答、聚合站
 *   其他   （企业官网、博客、视频页、论坛等）不打标签
 * 标签只是信息，不是指令；判不准时宁可留空。
 */
export function classifySource(url: string): "" | "[官方]" | "[媒体]" | "[二手]" {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return "";
  }
  const host = parsed.hostname.toLowerCase();
  const path = parsed.pathname.toLowerCase();
  const hostPath = `${host}${path}`;

  // 个人账号页优先判定，避免知乎个人主页被整体归成二手
  const personal =
    /(^|\.)x\.com\/[^/]+\/status\//.test(hostPath) ||
    /(^|\.)twitter\.com\/[^/]+\/status\//.test(hostPath) ||
    /(^|\.)weibo\.com\/u\//.test(hostPath) ||
    /(^|\.)zhihu\.com\/people\//.test(hostPath);
  if (personal) return "[官方]";

  const secondParty =
    /(^|\.)baike\.baidu\.com$/.test(host) ||
    /(^|\.)wapbaike\.baidu\.com$/.test(host) ||
    /(^|\.)baike\.so\.com$/.test(host) ||
    /(^|\.)zhidao\.baidu\.com$/.test(host) ||
    /(^|\.)tieba\.baidu\.com$/.test(host) ||
    /(^|\.)wikipedia\.org$/.test(host) ||
    /(^|\.)zhihu\.com$/.test(host) ||
    /(^|\.)so\.com$/.test(host) ||
    /(^|\.)wenwen\.sogou\.com$/.test(host) ||
    /(^|\.)douban\.com$/.test(host) ||
    /(^|\.)ask\./.test(host);
  if (secondParty) return "[二手]";

  if (/(^|\.)(edu|edu\.cn|ac\.cn|gov|gov\.cn)$/.test(host)) return "[官方]";

  if (/(^|\.)news\./.test(host) || /daily/.test(host) || /times/.test(host) || /\/news\//.test(path)) {
    return "[媒体]";
  }
  return "";
}

/** 单条结果的文本块：标题行前加来源标签（判定不出就不加）。 */
export function formatHit(index: number, hit: { url: string; title?: string; backend: string; site_name?: string; date?: string; snippet?: string; content?: string }): string {
  const label = classifySource(hit.url);
  return [
    `[${index}] ${label ? `${label} ` : ""}${hit.title || "(无标题)"}`,
    `URL: ${hit.url}`,
    `来源: ${hit.backend}${hit.site_name ? ` / ${hit.site_name}` : ""}${hit.date ? `   日期: ${hit.date}` : ""}`,
    `摘要: ${hit.snippet ?? ""}`,
    hit.content ? `正文: ${hit.content.slice(0, 1200)}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

/**
 * 单次搜索返回条数：默认 5，最多 8。
 *
 * 条数直接决定返回长度（count=20 曾一次返回 29k 字符），而多出来的结果大多是
 * 重复或噪声。钳到 10 是「召回够用 + token 可控」的折中；需要更多时应该换关键词。
 */
export function clampSearchCount(raw: unknown): number {
  const value = Number(raw ?? 5);
  if (!Number.isFinite(value)) return 5;
  return Math.min(8, Math.max(1, Math.floor(value)));
}
export const webSearchTool: Tool = {
  schema: {
    name: "web_search",
    description:
      "联网搜索实时网页信息。支持多搜索后端：bing、360(so)、serper、tavily、deepseek，以及 fusion（融合全部可用后端并去重；某个后端失败会自动用其它后端兜底）。返回标题、链接、摘要和网页正文。需要外部信息时优先用它，不要凭记忆编造。",
    parameters: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "搜索词，1-128 个字符。支持 site:、-、\"精确短语\"、after:、before: 等语法。",
        },
        count: { type: "number", description: "返回结果条数，1-8，建议 5（调大只会让返回更长，不保证更准）。" },
        backend: {
          type: "string",
          enum: ["bing", "so", "deepseek", "tavily", "serper", "fusion"],
          description: "指定搜索后端（bing/so/deepseek/tavily/serper/fusion）；不传则用环境变量 SEARCH_BACKEND（默认 fusion）。",
        },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },

  async run(args, ctx): Promise<ToolResult> {
    const query = String(args.query ?? "").trim();
    if (!query) return { ok: false, content: "query 不能为空" };
    const count = clampSearchCount(args.count);
    const requested = String(args.backend ?? process.env.SEARCH_BACKEND ?? "fusion").toLowerCase();

    // 统一执行层通过 ctx.signal 注入超时/取消；直接调用本工具时再用 40 秒本地兜底。
    const signal = ctx.signal ?? AbortSignal.timeout(40_000);

    try {
      let hits: SearchHit[] = [];
      let used: string[] = [];
      let failed: string[] = [];

      if (requested === "fusion") {
        const fused = await searchFusion(query, count, signal);
        hits = fused.hits;
        used = fused.used;
        failed = fused.failed;
        if (used.length === 0) {
          return { ok: false, content: `所有搜索后端都失败：${failed.join(" | ")}` };
        }
      } else {
        const name = requested as BackendName;
        if (!(name in BACKENDS)) {
          return { ok: false, content: `未知后端：${requested}（可选 bing/so/deepseek/tavily/serper/fusion）` };
        }
        let primaryFailed = "";
        if (!backendAvailable(name)) {
          primaryFailed = `${name} 不可用：缺少对应的 API Key`;
        } else {
          try {
            hits = await BACKENDS[name](query, count, withTimeout(signal, BACKEND_TIMEOUT_MS * 2));
          } catch (error) {
            primaryFailed = `${name}: ${String((error as Error)?.message ?? error).slice(0, 120)}`;
            hits = [];
          }
        }
        if (hits.length === 0) {
          // 指定后端失败 / 没结果：用其余可用后端兜底（Bing、360 免 key）
          if (primaryFailed) failed.push(primaryFailed);
          const fused = await searchFusion(query, count, signal);
          if (fused.used.length > 0) {
            hits = fused.hits;
            used = fused.used;
            failed = failed.concat(fused.failed);
          } else {
            used = [name];
            failed = failed.concat(fused.failed);
          }
        } else {
          used = [name];
        }
      }

      const content = [
        `后端: ${used.join(" + ")}${failed.length ? `（失败: ${failed.join("; ")}）` : ""}`,
        "",
        ...hits.map((hit, i) => formatHit(i + 1, hit)),
      ].join("\n\n");

      return {
        ok: hits.length > 0,
        content: content || "搜索完成，但没有匹配结果。",
        meta: { count: hits.length, backends: used, failed, mode: requested },
      };
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return { ok: false, content: `Search 调用失败: ${detail}` };
    }
  },
};

/** 供测试与自测脚本使用：直接调某个后端，不经过 ToolRegistry。 */
export const __testing = { searchBing, searchBingRss, searchBingHtml, searchSo360, searchFusion };