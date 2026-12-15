/**
 * core/tools/extract-links.ts —— 从一个页面里抽外链。
 *
 * 和 fetch_page 的分工：fetch_page 解决「这一页写了什么」，extract_links 解决
 * 「这一页指向哪里」。论坛目录、检索结果页、维基参考文献、公司投资者关系列表
 * 这类页面上，正文往往没用，真正值钱的是那些链接。
 *
 * 复用 fetch_page 的取页约定：跟随重定向、20 秒超时、2MB 上限、按声明编码解码。
 * 不执行 JS，因此 SPA 站点的链接可能抽不到——这是刻意的：无依赖、可预测。
 */
import type { Tool, ToolResult } from "../types";
import { decodeHtml } from "./fetch-page";

const USER_AGENT = "Mozilla/5.0 (compatible; AgentHarness/0.1; +https://deepseek.com)";
const MAX_BYTES = 2_000_000;
const DEFAULT_MAX_LINKS = 20;
const MAX_LINKS = 50;

interface FoundLink {
  text: string;
  url: string;
}

function stripTags(text: string): string {
  return text
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, " ")
    .trim();
}

/** 抽 <a href>，相对地址转绝对，按 URL 去重（保留首次出现的锚文本）。 */
export function parseLinks(html: string, baseUrl: string): FoundLink[] {
  const seen = new Set<string>();
  const links: FoundLink[] = [];
  const pattern = /<a\b[^>]*?href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(html)) !== null) {
    const href = match[1]!.trim();
    if (!href || href.startsWith("#")) continue;
    if (/^(javascript|mailto|tel|data):/i.test(href)) continue;

    let absolute: URL;
    try {
      absolute = new URL(href, baseUrl);
    } catch {
      continue;
    }
    if (absolute.protocol !== "http:" && absolute.protocol !== "https:") continue;
    absolute.hash = "";

    const key = absolute.toString();
    if (seen.has(key)) continue;
    seen.add(key);
    links.push({ text: stripTags(match[2] ?? ""), url: key });
  }
  return links;
}

export const extractLinksTool: Tool = {
  schema: {
    name: "extract_links",
    description: "抽取网页里的链接（<a href>）：相对转绝对、去重。适合先拿目录/检索页再挑正文页。",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string", description: "页面地址（http/https）" },
        max_links: { type: "number", description: "最多返回条数，默认 20，上限 50" },
        same_host_only: { type: "boolean", description: "只保留同主机链接" },
        keyword: { type: "string", description: "锚文本或 URL 含该词才保留" },
      },
      required: ["url"],
      additionalProperties: false,
    },
  },
  async run(args, ctx): Promise<ToolResult> {
    const rawUrl = String(args.url ?? "").trim();
    if (!/^https?:\/\//i.test(rawUrl)) {
      return { ok: false, content: `extract_links 需要一个完整的 http/https 地址，收到：${rawUrl || "(空)"}` };
    }

    const limit = Math.min(MAX_LINKS, Math.max(1, Number(args.max_links ?? DEFAULT_MAX_LINKS) || DEFAULT_MAX_LINKS));
    const sameHostOnly = args.same_host_only === true;
    const keyword = String(args.keyword ?? "").trim().toLowerCase();

    const signal = ctx.signal ?? AbortSignal.timeout(20_000);
    let url: URL;
    try {
      url = new URL(rawUrl);
    } catch {
      return { ok: false, content: `URL 解析失败：${rawUrl}` };
    }

    let response: Response;
    try {
      response = await fetch(url, {
        redirect: "follow",
        signal,
        headers: { "user-agent": USER_AGENT, accept: "text/html,application/xhtml+xml" },
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return { ok: false, content: `抓取失败（网络/超时）：${url.toString()} — ${detail}` };
    }

    if (response.status === 401 || response.status === 403 || response.status === 429) {
      return {
        ok: false,
        content:
          `抓取被拒：HTTP ${response.status} ${url.toString()}。` +
          "该站反爬，链接抽取不可用；请改用 fetch_page（会走文档抽取）或换一个来源。",
      };
    }
    if (!response.ok) {
      return { ok: false, content: `抓取失败：HTTP ${response.status} ${url.toString()}` };
    }

    const buffer = Buffer.from(await response.arrayBuffer());
    const decoded = decodeHtml(buffer.subarray(0, MAX_BYTES), response.headers.get("content-type") ?? "");
    const host = url.hostname.toLowerCase();

    let links = parseLinks(decoded.html, response.url || url.toString());
    if (sameHostOnly) {
      links = links.filter((link) => {
        try {
          return new URL(link.url).hostname.toLowerCase() === host;
        } catch {
          return false;
        }
      });
    }
    if (keyword) {
      links = links.filter(
        (link) => link.text.toLowerCase().includes(keyword) || link.url.toLowerCase().includes(keyword),
      );
    }

    const shown = links.slice(0, limit);
    const lines = [
      `URL: ${response.url || url.toString()}`,
      `STATUS: ${response.status}`,
      `LINKS: ${links.length}${links.length > shown.length ? `（仅列前 ${shown.length} 条）` : ""}`,
      ...(sameHostOnly ? ["SAME_HOST_ONLY: true"] : []),
      ...(keyword ? [`KEYWORD: ${keyword}`] : []),
      "---",
      ...(shown.length > 0
        ? shown.map((link, i) => `${i + 1}. ${link.text || "(无锚文本)"} — ${link.url}`)
        : ["(页面里没有匹配的链接)"]),
    ];

    return {
      ok: true,
      content: lines.join("\n"),
      meta: { url: url.toString(), links: links.length, shown: shown.length },
    };
  },
};
