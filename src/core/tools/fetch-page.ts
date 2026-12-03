/**
 * core/tools/fetch-page.ts —— 最小可用爬虫工具。
 *
 * 做四件事：发请求（带超时与 UA）、把 HTML 压成正文、提取页面图片直链、截断到预算内。
 * 找「原图」时，正文往往没用，真正需要的是 og:image / <img> 里的图片地址。
 */
import type { Tool, ToolResult } from "../types";

const USER_AGENT = "Mozilla/5.0 (compatible; AgentHarness/0.1; +https://deepseek.com)";
const MAX_BYTES = 2_000_000;
const MAX_IMAGES = 12;

const ENTITIES: Record<string, string> = {
  "&nbsp;": " ",
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&#39;": "'",
  "&apos;": "'",
  "&mdash;": "—",
  "&ndash;": "–",
  "&hellip;": "…",
};

function decodeEntities(s: string): string {
  return s
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, code: string) => String.fromCodePoint(Number.parseInt(code, 16)))
    .replace(/&#(\d+);/g, (_, code: string) => String.fromCodePoint(Number(code)));
}

export function htmlToText(html: string): { title: string; text: string } {
  const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1]?.trim() ?? "";

  const stripped = html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|noscript|svg|template)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<(br|\/p|\/div|\/li|\/tr|\/h[1-6]|\/section|\/article)\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, " ");

  const text = stripped
    .replace(/&[a-z#0-9]+;/gi, (entity) => ENTITIES[entity.toLowerCase()] ?? entity)
    .replace(/[ \t\u00a0]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .split("\n")
    .map((line) => line.trim())
    .join("\n")
    .trim();

  return { title: title.replace(/\s+/g, " "), text };
}

function attribute(tag: string, name: string): string {
  const match = new RegExp(`${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i").exec(tag);
  return decodeEntities(match?.[1] ?? match?.[2] ?? match?.[3] ?? "").trim();
}

function pickLargestSrcset(value: string): string {
  let best = "";
  let bestScore = -1;
  for (const part of value.split(",")) {
    const [rawUrl, descriptor = ""] = part.trim().split(/\s+/, 2);
    if (!rawUrl) continue;
    const score = Number.parseFloat(descriptor) || 0;
    if (score >= bestScore) {
      best = rawUrl;
      bestScore = score;
    }
  }
  return best;
}

/** 过滤 logo/图标/统计像素等明显不是正文配图的资源。 */
function isAssetNoise(url: string): boolean {
  let pathname = "";
  try {
    pathname = new URL(url).pathname.toLowerCase();
  } catch {
    return true;
  }
  const name = pathname.split("/").pop() ?? "";
  if (/\.svg(?:$|\?)/i.test(url)) return true;
  if (/^(?:logo|icon|avatar|qrcode|qr-code|share|spacer|blank|pixel|loading|placeholder|sprite|download)[^/]*\.(?:gif|png|jpe?g|webp)$/i.test(name)) {
    return true;
  }
  if (/(?:^|\/)(?:spacer|blank|pixel|1x1)(?:[._-]|$)/i.test(pathname)) return true;
  return false;
}

function resolveImageUrl(raw: string, baseUrl: string): string {
  const value = raw.trim();
  if (!value || /^(?:data|blob|javascript|mailto):/i.test(value) || value.startsWith("#")) return "";
  try {
    const url = new URL(value, baseUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") return "";
    if (isAssetNoise(url.toString())) return "";
    return url.toString();
  } catch {
    return "";
  }
}

/**
 * 从 HTML 里提取图片直链：og:image / twitter:image 优先，然后是 img 的 src/data-src/srcset。
 * 相对路径按页面最终 URL 解析；过滤 logo、图标、占位图；去重后最多返回 12 条。
 */
export function extractImageUrls(html: string, baseUrl: string, limit = MAX_IMAGES): string[] {
  const urls: string[] = [];
  const seen = new Set<string>();
  const add = (raw: string): void => {
    const resolved = resolveImageUrl(raw, baseUrl);
    if (!resolved || seen.has(resolved)) return;
    seen.add(resolved);
    urls.push(resolved);
  };

  // OpenGraph / Twitter 卡片图通常是文章主图，优先给。
  for (const match of html.matchAll(
    /<meta\s+[^>]*(?:property|name)\s*=\s*["'](?:og:image(?::secure_url|:url)?|twitter:image(?::src)?)["'][^>]*content\s*=\s*["']([^"']+)["'][^>]*>/gi,
  )) {
    add(match[1] ?? "");
  }
  for (const match of html.matchAll(
    /<meta\s+[^>]*content\s*=\s*["']([^"']+)["'][^>]*(?:property|name)\s*=\s*["'](?:og:image(?::secure_url|:url)?|twitter:image(?::src)?)["'][^>]*>/gi,
  )) {
    add(match[1] ?? "");
  }
  for (const match of html.matchAll(/<link\s+[^>]*rel\s*=\s*["']image_src["'][^>]*href\s*=\s*["']([^"']+)["'][^>]*>/gi)) {
    add(match[1] ?? "");
  }

  for (const match of html.matchAll(/<img\b[^>]*>/gi)) {
    const tag = match[0];
    const width = Number(attribute(tag, "width") || 0);
    const height = Number(attribute(tag, "height") || 0);
    if ((width > 0 && width < 120) || (height > 0 && height < 120)) continue;
    if (width === 1 || height === 1) continue;

    for (const attr of ["data-src", "data-original", "data-lazy-src", "data-actualsrc", "data-url", "src"]) {
      const value = attribute(tag, attr);
      if (value) add(value);
    }
    const srcset = attribute(tag, "srcset");
    if (srcset) add(pickLargestSrcset(srcset));
    if (urls.length >= limit) break;
  }

  return urls.slice(0, limit);
}

export const fetchPageTool: Tool = {
  schema: {
    name: "fetch_page",
    description:
      "抓取一个 http/https 网页，返回标题、正文，以及页面里的图片直链（og:image / img，最多 12 条）。找原图、图片链接时优先用它打开原始文章。",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string", description: "完整 URL，必须带 http:// 或 https://" },
        max_chars: { type: "number", description: "正文最多返回多少字符，默认 3000" },
        include_images: {
          type: "boolean",
          description: "是否附带页面图片直链，默认 true；只要正文时设为 false。",
        },
      },
      required: ["url"],
      additionalProperties: false,
    },
  },
  async run(args, ctx): Promise<ToolResult> {
    const rawUrl = String(args.url);
    const url = new URL(rawUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return { ok: false, content: `只支持 http/https，收到：${url.protocol}` };
    }

    const maxChars = Number(args.max_chars ?? 3000);
    const includeImages = args.include_images !== false;
    // 统一执行层通过 ctx.signal 注入超时/取消；直接调用本工具时再用 20 秒本地兜底。
    const signal = ctx.signal ?? AbortSignal.timeout(20_000);

    const response = await fetch(url, {
      redirect: "follow",
      signal,
      headers: { "user-agent": USER_AGENT, accept: "text/html,application/xhtml+xml" },
    });

    const buffer = Buffer.from(await response.arrayBuffer());
    const html = buffer.subarray(0, MAX_BYTES).toString("utf8");
    const { title, text } = htmlToText(html);
    const clipped = text.length > maxChars ? `${text.slice(0, maxChars)}\n…（正文已截断）` : text;
    const images = includeImages ? extractImageUrls(html, response.url) : [];
    const imageLines = includeImages
      ? ["IMAGES:", ...(images.length > 0 ? images.map((image, i) => `${i + 1}. ${image}`) : ["(none)"]), ""]
      : [];

    const content = [
      `URL: ${response.url}`,
      `STATUS: ${response.status}`,
      `TITLE: ${title || "(无标题)"}`,
      `BYTES: ${buffer.length}`,
      ...imageLines,
      "---",
      clipped,
    ].join("\n");

    return {
      ok: response.ok,
      content,
      meta: { status: response.status, title, chars: text.length, images: images.length, url: response.url },
    };
  },
};