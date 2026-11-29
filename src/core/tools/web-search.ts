/**
 * core/tools/web-search.ts —— 多后端联网搜索工具。
 *
 * 支持四个搜索后端（search backend）：
 *   - deepseek : DeepSeek 官方 Search API（POST /v1/tools/search，需 DEEPSEEK_API_KEY）
 *   - bing     : Bing 结果页抓取（免费、无需 key）
 *   - tavily   : Tavily Search API（需 TAVILY_API_KEY）
 *   - serper   : Serper Google Search API（需 SERPER_API_KEY）
 *
 * 通过环境变量 SEARCH_BACKEND 选择默认后端，可选：
 *   deepseek | bing | tavily | serper | fusion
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

type BackendName = "deepseek" | "bing" | "tavily" | "serper";

const DEEPSEEK_SEARCH_URL = "https://api.deepseek.com/v1/tools/search";
const TAVILY_SEARCH_URL = "https://api.tavily.com/search";
const SERPER_SEARCH_URL = "https://google.serper.dev/search";
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";

function decodeEntities(s: string): string {
  return s
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&[a-z#0-9]+;/gi, "");
}

/** 后端 1：DeepSeek 官方 Search API */
async function searchDeepseek(query: string, count: number, signal: AbortSignal): Promise<SearchHit[]> {
  const apiKey = process.env.DEEPSEEK_API_KEY ?? "";
  if (!apiKey) throw new Error("缺少 DEEPSEEK_API_KEY");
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

/** 后端 2：Bing 结果页抓取（免费兜底，无需 key） */
async function searchBing(query: string, count: number, signal: AbortSignal): Promise<SearchHit[]> {
  const url = `https://www.bing.com/search?q=${encodeURIComponent(query)}&setlang=zh-cn`;
  const response = await fetch(url, { headers: { "user-agent": UA }, signal, redirect: "follow" });
  const html = await response.text();
  if (!response.ok) throw new Error(`Bing ${response.status}`);

  const hits: SearchHit[] = [];
  for (const block of html.match(/<li class="b_algo"[\s\S]*?<\/li>/g) ?? []) {
    const link = block.match(/<h2[^>]*>[\s\S]*?<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/);
    if (!link) continue;
    const para = block.match(/<p[^>]*>([\s\S]*?)<\/p>/);
    hits.push({
      title: decodeEntities((link[2] ?? "").replace(/<[^>]+>/g, "")).trim(),
      url: decodeEntities(link[1] ?? ""),
      snippet: para?.[1] ? decodeEntities(para[1].replace(/<[^>]+>/g, "")).trim() : "",
      backend: "bing",
    });
    if (hits.length >= count) break;
  }
  // 过长查询偶尔空结果：退化成首个关键词重试一次
  if (hits.length === 0 && query.includes(" ")) {
    return searchBing(query.split(" ")[0] ?? query, count, signal);
  }
  return hits;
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

/** 后端 4：Serper Google Search API（需 SERPER_API_KEY） */
async function searchSerper(query: string, count: number, signal: AbortSignal): Promise<SearchHit[]> {
  const apiKey = process.env.SERPER_API_KEY ?? "";
  if (!apiKey) throw new Error("缺少 SERPER_API_KEY");
  const response = await fetch(SERPER_SEARCH_URL, {
    method: "POST",
    headers: { "content-type": "application/json", "X-API-KEY": apiKey },
    body: JSON.stringify({ q: query, num: count }),
    signal,
  });
  const raw = await response.text();
  if (!response.ok) throw new Error(`Serper ${response.status}: ${raw.slice(0, 200)}`);
  const data = JSON.parse(raw) as { organic?: Array<Record<string, unknown>> };
  return (data.organic ?? []).map((r) => ({
    title: String(r.title ?? ""),
    url: String(r.link ?? ""),
    snippet: String(r.snippet ?? ""),
    date: typeof r.date === "string" ? r.date : undefined,
    backend: "serper",
  }));
}

const BACKENDS: Record<BackendName, (q: string, n: number, s: AbortSignal) => Promise<SearchHit[]>> = {
  deepseek: searchDeepseek,
  bing: searchBing,
  tavily: searchTavily,
  serper: searchSerper,
};

/** 后端是否可用：bing 永远可用，其余看有没有 key。 */
function backendAvailable(name: BackendName): boolean {
  if (name === "bing") return true;
  if (name === "deepseek") return Boolean(process.env.DEEPSEEK_API_KEY);
  if (name === "tavily") return Boolean(process.env.TAVILY_API_KEY);
  if (name === "serper") return Boolean(process.env.SERPER_API_KEY);
  return false;
}

/** fusion：并发跑所有可用后端，按 URL 去重合并，保留最先出现的来源标记。 */
async function searchFusion(query: string, count: number, signal: AbortSignal): Promise<{ hits: SearchHit[]; used: string[]; failed: string[] }> {
  const names = (Object.keys(BACKENDS) as BackendName[]).filter(backendAvailable);
  const settled = await Promise.allSettled(names.map((name) => BACKENDS[name](query, count, signal)));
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

export const webSearchTool: Tool = {
  schema: {
    name: "web_search",
    description:
      "联网搜索实时网页信息。支持多搜索后端：deepseek、bing、tavily、serper，以及 fusion（融合全部可用后端并去重）。返回标题、链接、摘要和网页正文。需要外部信息时优先用它，不要凭记忆编造。",
    parameters: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "搜索词，1-128 个字符。支持 site:、-、\"精确短语\"、after:、before:、lang: 等语法。",
        },
        count: { type: "number", description: "返回结果条数，1-50，默认 5。" },
        backend: {
          type: "string",
          enum: ["deepseek", "bing", "tavily", "serper", "fusion"],
          description: "指定搜索后端；不传则用环境变量 SEARCH_BACKEND 的值（默认 fusion）。",
        },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },

  async run(args, ctx): Promise<ToolResult> {
    const query = String(args.query ?? "").trim();
    if (!query) return { ok: false, content: "query 不能为空" };
    const count = Math.min(50, Math.max(1, Number(args.count ?? 5)));
    const requested = String(args.backend ?? process.env.SEARCH_BACKEND ?? "fusion").toLowerCase();

    const timeout = AbortSignal.timeout(40_000);
    const signal = ctx.signal ? AbortSignal.any([ctx.signal, timeout]) : timeout;

    try {
      let hits: SearchHit[];
      let used: string[];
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
          return { ok: false, content: `未知后端：${requested}（可选 deepseek/bing/tavily/serper/fusion）` };
        }
        if (!backendAvailable(name)) {
          return { ok: false, content: `后端 ${name} 不可用：缺少对应的 API Key` };
        }
        hits = await BACKENDS[name](query, count, signal);
        used = [name];
      }

      const content = [
        `后端: ${used.join(" + ")}${failed.length ? `（失败: ${failed.join("; ")}）` : ""}`,
        "",
        ...hits.map((hit, i) =>
          [
            `[${i + 1}] ${hit.title || "(无标题)"}`,
            `URL: ${hit.url}`,
            `来源: ${hit.backend}${hit.site_name ? ` / ${hit.site_name}` : ""}${hit.date ? `   日期: ${hit.date}` : ""}`,
            `摘要: ${hit.snippet}`,
            hit.content ? `正文: ${hit.content.slice(0, 1200)}` : "",
          ].filter(Boolean).join("\n"),
        ),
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
