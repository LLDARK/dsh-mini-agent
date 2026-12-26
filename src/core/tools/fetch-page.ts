/**
 * core/tools/fetch-page.ts —— 最小可用爬虫工具。
 *
 * 做四件事：发请求（带超时与 UA）、把 HTML 压成正文、提取页面图片直链、截断到预算内。
 * 找「原图」时，正文往往没用，真正需要的是 og:image / <img> 里的图片地址。
 */
import type { Tool, ToolResult } from "../types";
import { clipWithFocus, focusNotice } from "./excerpt";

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

const TAVILY_EXTRACT_URL = "https://api.tavily.com/extract";

/**
 * 用 Tavily 的抽取接口读「读不了的东西」。
 *
 * 直接 fetch 有两个死穴：PDF 只能拿到二进制，知乎/微博这类站点直接 403。
 * Tavily 在服务端渲染后再取正文，这两种情况都能救回来，而且是**搜索**服务，
 * 不涉及第三方大模型调用。
 */
async function extractWithTavily(
  url: string,
  signal: AbortSignal,
): Promise<{ text: string; title: string } | undefined> {
  const apiKey = process.env.TAVILY_API_KEY ?? "";
  if (!apiKey) return undefined;
  try {
    const response = await fetch(TAVILY_EXTRACT_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ api_key: apiKey, urls: [url], extract_depth: "advanced", include_images: false }),
      signal,
    });
    if (!response.ok) return undefined;
    const data = (await response.json()) as {
      results?: Array<{ url?: string; raw_content?: string; title?: string }>;
    };
    const hit = data.results?.[0];
    const text = String(hit?.raw_content ?? "").trim();
    if (!text) return undefined;
    return { text, title: String(hit?.title ?? "") };
  } catch {
    return undefined;
  }
}

function looksLikePdf(url: string): boolean {
  return /\.pdf(?:[?#]|$)/i.test(url);
}

/** 从 content-type 或 HTML 头部的 meta 里取 charset（小写、去引号）。 */
export function sniffCharset(head: string, contentType: string): string {
  const fromHeader = /charset\s*=\s*["']?([\w-]+)/i.exec(contentType)?.[1];
  if (fromHeader) return fromHeader.toLowerCase();
  const fromMeta = /<meta[^>]+charset\s*=\s*["']?([\w-]+)/i.exec(head)?.[1];
  if (fromMeta) return fromMeta.toLowerCase();
  const fromEquiv =
    /<meta[^>]+http-equiv\s*=\s*["']?content-type["']?[^>]*content\s*=\s*["'][^"']*charset\s*=\s*([\w-]+)/i.exec(head)?.[1];
  return fromEquiv ? fromEquiv.toLowerCase() : "";
}

function replacementRatio(text: string): number {
  if (text.length === 0) return 0;
  let bad = 0;
  for (const char of text) if (char === "\uFFFD") bad += 1;
  return bad / text.length;
}

/** 字节本身是否是合法 UTF-8。GBK 页面通常不合法，据此可以反过来判断声明是否可信。 */
function isValidUtf8(buffer: Buffer): boolean {
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(buffer);
    return true;
  } catch {
    return false;
  }
}

export interface DecodedHtml {
  html: string;
  /** 实际生效的编码；回退时是 "utf-8(fallback)"。 */
  charset: string;
  /** 声明与实际不符、解码质量差时为 true。 */
  suspicious: boolean;
}

/**
 * 按声明编码解码 HTML 正文。
 *
 * 顺序刻意是「先信字节、再信声明」：中文站里 GBK 页面和「声明 GBK 实际 UTF-8」都存在，
 * 先用 fatal 的 UTF-8 试解一次——能解通就说明本身就是 UTF-8，忽略错误声明，
 * 避免按 GBK 解出一屏乱码（那比原来更糟）。
 */
export function decodeHtml(buffer: Buffer, contentType: string): DecodedHtml {
  if (isValidUtf8(buffer)) {
    return { html: buffer.toString("utf8"), charset: "utf-8", suspicious: false };
  }

  const charset = sniffCharset(buffer.subarray(0, 4096).toString("latin1"), contentType);
  if (!charset || /^utf-?8$/i.test(charset)) {
    // 声明是 UTF-8（或没声明）但字节不合法：只能按 UTF-8 解，替换符会说明问题
    return { html: buffer.toString("utf8"), charset: "utf-8", suspicious: true };
  }

  try {
    const decoded = new TextDecoder(charset).decode(buffer);
    if (replacementRatio(decoded) > 0.01) {
      return { html: buffer.toString("utf8"), charset: "utf-8(fallback)", suspicious: true };
    }
    return { html: decoded, charset, suspicious: false };
  } catch {
    // 不认识的编码标签：回退 UTF-8，并标记可疑
    return { html: buffer.toString("utf8"), charset: "utf-8(fallback)", suspicious: true };
  }
}

/** 截断时必须说清「只给了多少、总共有多少、下一步做什么」，否则模型会凭记忆补全。 */
function truncatedNotice(returned: number, total: number): string {
  return (
    `[截断] 当前只返回前 ${returned} 字符，原文共 ${total} 字符。` +
    "学历/年份/数字等关键信息可能在后文：请把 max_chars 调大后重抓同一 URL，" +
    "或换来源；不要凭记忆补全缺失内容。"
  );
}

function renderDocument(
  url: string,
  title: string,
  text: string,
  maxChars: number,
  engine: string,
  focus: readonly string[] = [],
  offset = 0,
): string {
  let clipped: string;
  if (offset > 0) {
    // 分段续读：从 offset 开始切一段，并告诉模型下一段从哪继续
    const start = Math.min(offset, text.length);
    const slice = text.slice(start, start + maxChars);
    const next = start + slice.length;
    clipped =
      `${slice}\n[续读] 从第 ${start} 字符开始，本次返回 ${slice.length} 字符，原文共 ${text.length} 字符；` +
      (next < text.length ? `后文还没读完：用 offset=${next} 继续读取同一 URL。` : "已到末尾。");
  } else {
    const excerpt = clipWithFocus(text, focus, maxChars);
    clipped = excerpt ? `${excerpt.text}\n${focusNotice(text.length, excerpt)}` : text;
  }
  return [
    `URL: ${url}`,
    `TITLE: ${title || "(无标题)"}`,
    `CHARS: ${text.length}`,
    `ENGINE: ${engine}`,
    "---",
    clipped,
  ].join("\n");
}

/** 自动附带的图片：最多 2 张、单张不超过 4MB（避免每次抓取把上下文撑爆）。 */
const AUTO_IMAGE_LIMIT = 2;
const AUTO_IMAGE_MAX_BYTES = 4 * 1024 * 1024;

/**
 * 把页面里的主要图片下载成 data URI，随 fetch_page 结果一起交给模型。
 * 这样模型下一轮就能直接「看到」网页图表/榜单截图，不必再单独调 view_image。
 * 单张失败不影响正文。
 */
async function downloadImageDataUris(urls: readonly string[], signal?: AbortSignal): Promise<string[]> {
  const out: string[] = [];
  for (const imageUrl of urls.slice(0, AUTO_IMAGE_LIMIT)) {
    try {
      const timeout = AbortSignal.timeout(8000);
      const composed = signal ? AbortSignal.any([signal, timeout]) : timeout;
      const response = await fetch(imageUrl, { signal: composed, headers: { accept: "image/*" } });
      if (!response.ok) continue;
      const mime = (response.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
      if (!mime.startsWith("image/")) continue;
      const buffer = Buffer.from(await response.arrayBuffer());
      if (buffer.byteLength === 0 || buffer.byteLength > AUTO_IMAGE_MAX_BYTES) continue;
      out.push(`data:${mime};base64,${buffer.toString("base64")}`);
    } catch {
      // 单张图片下载失败：忽略，正文照常返回
    }
  }
  return out;
}
/**
 * 央视网文章页的视频封面：页面把视频嵌在 CNTV 播放器里（videoCenterId），
 * 正文只转述视频内容，封面/关键帧不在页面 <img> 里。
 * 读 videoCenterId → cntv 视频信息接口 → 拿封面图（800px 竖图）供后续自动附上。
 */
async function fetchCctvVideoInfo(
  html: string,
  signal?: AbortSignal,
): Promise<{ title?: string; image?: string } | undefined> {
  const match = /videoCenterId\s*:\s*["']([A-Za-z0-9]{16,})["']/i.exec(html);
  if (!match) return undefined;
  const timeout = AbortSignal.timeout(8_000);
  const composed = signal ? AbortSignal.any([signal, timeout]) : timeout;
  try {
    const res = await fetch(`https://vdn.apps.cntv.cn/api/getHttpVideoInfo.do?pid=${match[1]}`, { signal: composed });
    if (!res.ok) return undefined;
    const data = (await res.json()) as { title?: unknown; image?: unknown };
    const image = typeof data.image === "string" ? data.image : undefined;
    const title = typeof data.title === "string" ? data.title : undefined;
    if (!image) return undefined;
    return { ...(title ? { title } : {}), image };
  } catch {
    return undefined;
  }
}
export const fetchPageTool: Tool = {
  timeoutMs: 15_000,
  schema: {
    name: "fetch_page",
    description:
      "抓取一个 https 网页，返回标题、正文，以及页面里的图片直链（og:image / img，最多 12 条）。页面主要图片会自动附上（最多 2 张，下一轮你直接能看到图表/截图；央视网等视频页还会附上视频封面）；PDF 和被反爬拦截的页面会自动改用文档抽取。正文被截断时用 offset 续读后文；明文 http 页面会被拒绝，请改用 https 入口或换来源。",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string", description: "完整 URL，必须带 http:// 或 https://" },
        max_chars: { type: "number", description: "正文最多返回多少字符，默认 3000；读财报/长文可调到 6000" },
        include_images: {
          type: "boolean",
          description: "是否附带页面图片直链，默认 true；只要正文时设为 false。",
        },
        focus: {
          type: "string",
          description: "想优先保留的关键词/实体（可选）：长文会优先返回含这些词的段落。",
        },
        offset: {
          type: "number",
          description: "正文起始字符位置，默认 0；上次返回被截断时用它续读后文（不会重头再读）。",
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
    // 明文 HTTP 会被平台代理拦下并中止整题：直接拒绝，让模型换来源/换 https 入口
    // （本机回环地址除外：本地测试服务器常用 http）
    const isLoopback = ["localhost", "127.0.0.1", "::1", "[::1]"].includes(url.hostname);
    if (url.protocol === "http:" && !isLoopback) {
      return {
        ok: false,
        content:
          `拒绝抓取明文 HTTP 页面：${rawUrl}。平台代理会拦截明文连接并中止整题；` +
          "请改用同域名的 https:// 入口，或换一个来源（检索摘要/其他站点）继续查，不要反复重试这个 http 地址。",
      };
    }

    const maxChars = Number(args.max_chars ?? 3000);
    const offset = Math.max(0, Math.floor(Number(args.offset ?? 0) || 0));
    const focus = (Array.isArray(args.focus) ? args.focus : [args.focus])
      .filter((item): item is string => typeof item === "string")
      .map((item) => item.trim())
      .filter((item) => item.length > 0);
    const includeImages = args.include_images !== false;
    // 统一执行层通过 ctx.signal 注入超时/取消；直接调用本工具时再用 20 秒本地兜底。
    const signal = ctx.signal ?? AbortSignal.timeout(15_000);

    // PDF：硬抓只能得到二进制，直接走抽取
    if (looksLikePdf(url.toString())) {
      const doc = await extractWithTavily(url.toString(), signal);
      if (doc) {
        return {
          ok: true,
          content: renderDocument(url.toString(), doc.title, doc.text, maxChars, "tavily-extract", focus, offset),
          meta: { chars: doc.text.length, engine: "tavily-extract", url: url.toString() },
        };
      }
      return { ok: false, content: `PDF 抽取失败：${url.toString()}（未配置 TAVILY_API_KEY 或服务不可用）` };
    }

    const response = await fetch(url, {
      redirect: "follow",
      signal,
      headers: { "user-agent": USER_AGENT, accept: "text/html,application/xhtml+xml" },
    });

    const buffer = Buffer.from(await response.arrayBuffer());
    const decoded = decodeHtml(buffer.subarray(0, MAX_BYTES), response.headers.get("content-type") ?? "");
    const html = decoded.html;
    const { title, text } = htmlToText(html);

    // 被反爬拦住（403/401）或正文短得明显不正常时，换抽取接口再试一次
    const blocked = response.status === 401 || response.status === 403 || response.status === 429;
    if (!signal.aborted && (blocked || text.length < 300)) {
      const doc = await extractWithTavily(url.toString(), signal);
      if (doc && doc.text.length > text.length) {
        return {
          ok: true,
          content: renderDocument(response.url || url.toString(), doc.title || title, doc.text, maxChars, "tavily-extract", focus, offset),
          meta: { status: response.status, chars: doc.text.length, engine: "tavily-extract", url: url.toString() },
        };
      }
    }

    let clipped: string;
    if (offset > 0) {
      const start = Math.min(offset, text.length);
      const slice = text.slice(start, start + maxChars);
      const next = start + slice.length;
      clipped =
        `${slice}\n[续读] 从第 ${start} 字符开始，本次返回 ${slice.length} 字符，原文共 ${text.length} 字符；` +
        (next < text.length ? `后文还没读完：用 offset=${next} 继续读取同一 URL。` : "已到末尾。");
    } else {
      clipped =
        text.length > maxChars
          ? `${text.slice(0, maxChars)}\n${truncatedNotice(Math.min(maxChars, text.length), text.length)}`
          : text;
    }
    const images = includeImages ? extractImageUrls(html, response.url) : [];
    // 视频页（央视网 / CNTV 播放器）的封面不在 <img> 里：把它放到图片列表最前，随页面图片一起附上。
    // 这是页面本来就有的“视频封面”信息，不需要模型自己想到去调接口。
    const videoInfo = includeImages ? await fetchCctvVideoInfo(html, signal) : undefined;
    if (videoInfo?.image) images.unshift(videoInfo.image);
    const imageLines = includeImages
      ? ["IMAGES:", ...(images.length > 0 ? images.map((image, i) => `${i + 1}. ${image}`) : ["(none)"]), ""]
      : [];
    // 自动把页面主要图片下载并附上（下一轮模型能直接看到图表/截图）
    const attachedImages = includeImages && images.length > 0 ? await downloadImageDataUris(images, signal) : [];

    const content = [
      `URL: ${response.url}`,
      `STATUS: ${response.status}`,
      `TITLE: ${title || "(无标题)"}`,
      `BYTES: ${buffer.length}`,
      `CHARS: ${text.length}`,
      ...(videoInfo ? [`VIDEO: ${videoInfo.title ?? "(无标题)"}`, ...(videoInfo.image ? ["VIDEO_COVER: 已附上（第一张图片）"] : [])] : []),
      ...(decoded.charset === "utf-8" ? [] : [`ENCODING: ${decoded.charset}`]),
      ...(decoded.suspicious
        ? ["ENCODING_WARNING: 编码声明与实际不符，已按 UTF-8 回退，中文可能不准确；关键数字请换一个来源核对"]
        : []),
      ...imageLines,
      ...(attachedImages.length > 0
        ? [`IMAGES_ATTACHED: ${attachedImages.length} 张页面图片已随结果附上（下一轮你会直接看到；无需再调 view_image）`]
        : []),
      "---",
      clipped,
    ].join("\n");

    return {
      ok: response.ok,
      content,
      meta: {
        status: response.status,
        title,
        chars: text.length,
        images: attachedImages,
        imageCount: images.length,
        url: response.url,
      },
    };
  },
};