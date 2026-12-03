/**
 * core/tools/image-search.ts —— 图片 / GIF 直链搜索。
 *
 * 普通 web_search 只返回网页，模型拿不到「可以直接打开的图片地址」，
 * 于是用户要 gif 时它只能描述一堆文字。这里直接调用图片搜索接口，
 * 解析出原图/中图直链，让模型能把 gif / png / jpg 的直链原样交出去。
 *
 * 后端顺序：百度图片（中文长尾词命中率明显好于 Bing）→ Bing 图片兜底。
 */
import type { Tool, ToolResult } from "../types";

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";
const BAIDU_IMAGE_API = "https://image.baidu.com/search/acjson";

export type Engine = "baidu" | "bing";

export interface ImageHit {
  title: string;
  imageUrl: string;
  pageUrl: string;
  size?: string;
  engine: Engine;
}

function decodeEntities(s: string): string {
  return s
    .replace(/&quot;/g, '"')
    .replace(/&#34;/g, '"')
    .replace(/&amp;/g, "&")
    .replace(/&#38;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#39;/g, "'");
}

function cleanText(value: unknown): string {
  return decodeEntities(String(value ?? "").replace(/<[^>]+>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

function isGifUrl(url: string): boolean {
  return /\.gif(?:[?#]|$)/i.test(url);
}

function dedupe(hits: readonly ImageHit[]): ImageHit[] {
  const seen = new Set<string>();
  const out: ImageHit[] = [];
  for (const hit of hits) {
    const key = hit.imageUrl.replace(/[?#].*$/, "");
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(hit);
  }
  return out;
}

const STOPWORDS = new Set(["原图", "图片", "照片", "链接", "壁纸", "风格", "高清", "大全", "gif", "动图", "表情包", "的", "和", "与", "x", "×"]);
const SYNONYMS: Record<string, string[]> = {
  balenciaga: ["巴黎世家"],
  巴黎世家: ["balenciaga"],
  gucci: ["古驰"],
  古驰: ["gucci"],
  "dolce&gabbana": ["d&g", "杜嘉班纳"],
  "d&g": ["dolce&gabbana", "杜嘉班纳"],
  kenzo: ["高田贤三"],
  versace: ["范思哲"],
  prada: ["普拉达"],
};

function queryTokens(query: string): string[] {
  return [...new Set(
    query
      .toLowerCase()
      .split(/[\s,，、;；/|+×]+/)
      .map((token) => token.trim())
      .filter((token) => token.length >= 2 && !STOPWORDS.has(token)),
  )];
}

/**
 * 按查询词命中数排序：标题命中的权重高于出处页面。
 * 不直接丢弃结果——交给模型看标题，但至少把「同时命中主体和风格」的图排到前面。
 */
function rankByQuery(hits: readonly ImageHit[], query: string): ImageHit[] {
  const tokens = queryTokens(query);
  if (tokens.length === 0) return [...hits];
  const scored = hits.map((hit, index) => {
    const title = hit.title.toLowerCase();
    const page = hit.pageUrl.toLowerCase();
    let matched = 0;
    let score = 0;
    for (const token of tokens) {
      const variants = [token, ...(SYNONYMS[token] ?? [])];
      if (variants.some((variant) => title.includes(variant))) {
        matched += 1;
        score += 3;
      } else if (variants.some((variant) => page.includes(variant))) {
        matched += 1;
        score += 1;
      }
    }
    return { hit, index, matched, score };
  });
  return scored
    .sort((a, b) => b.matched - a.matched || b.score - a.score || a.index - b.index)
    .map((entry) => entry.hit);
}

function sourcePageUrl(item: Record<string, unknown>): string {
  // 百度把原始页面放在 replaceUrl[].FromURL 里；fromURL 本身是加密串，不能直接用。
  const replace = item.replaceUrl;
  if (Array.isArray(replace)) {
    for (const entry of replace) {
      if (!entry || typeof entry !== "object") continue;
      const raw = (entry as Record<string, unknown>).FromURL ?? (entry as Record<string, unknown>).FromUrl;
      if (typeof raw === "string" && /^https?:\/\//i.test(raw)) return raw;
    }
  }
  const raw = String(item.fromURL ?? "");
  return /^https?:\/\//i.test(raw) ? raw : "";
}

/** 百度图片 acjson 的解析单独抽出来，便于单测与排查。 */
export function parseBaiduImageItems(
  items: readonly Record<string, unknown>[],
  count: number,
): ImageHit[] {
  const hits: ImageHit[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const imageUrl = String(item.middleURL ?? item.thumbURL ?? item.hoverURL ?? "").trim();
    if (!/^https?:\/\//i.test(imageUrl) || seen.has(imageUrl)) continue;
    if (/\.svg(?:[?#]|$)/i.test(imageUrl)) continue;
    seen.add(imageUrl);

    const width = Number(item.width ?? 0);
    const height = Number(item.height ?? 0);
    hits.push({
      title: cleanText(item.fromPageTitleEnc ?? item.fromPageTitle ?? item.word ?? ""),
      imageUrl,
      pageUrl: sourcePageUrl(item),
      size: width && height ? `${width}x${height}` : undefined,
      engine: "baidu",
    });
    if (hits.length >= count) break;
  }
  return hits;
}

async function searchBaiduImages(query: string, count: number, signal: AbortSignal): Promise<ImageHit[]> {
  const params = new URLSearchParams({
    tn: "resultjson_com",
    ipn: "rj",
    ct: "201326592",
    is: "",
    fp: "result",
    word: query,
    pn: "0",
    rn: String(Math.max(30, count * 3)),
  });
  const response = await fetch(`${BAIDU_IMAGE_API}?${params.toString()}`, {
    headers: { "user-agent": UA, referer: "https://image.baidu.com/" },
    signal,
  });
  if (!response.ok) throw new Error(`Baidu 图片 ${response.status}`);
  const text = (await response.text()).replace(/^\uFEFF/, "");
  let data: { data?: Array<Record<string, unknown>> };
  try {
    data = JSON.parse(text) as { data?: Array<Record<string, unknown>> };
  } catch {
    // 百度偶尔返回带尾逗号/控制字符的 JSON，做一次最小修复再试
    data = JSON.parse(text.replace(/[\u0000-\u001f]+/g, " ").replace(/,\s*([}\]])/g, "$1")) as {
      data?: Array<Record<string, unknown>>;
    };
  }
  return parseBaiduImageItems(data.data ?? [], count);
}

/** Bing 图片结果页解析（百度接口异常时的兜底）。 */
async function searchBingImages(query: string, count: number, signal: AbortSignal): Promise<ImageHit[]> {
  const url = `https://www.bing.com/images/search?q=${encodeURIComponent(query)}&form=HDRSC2&first=1`;
  const response = await fetch(url, {
    headers: { "user-agent": UA, "accept-language": "zh-CN,zh;q=0.9,en;q=0.8" },
    signal,
    redirect: "follow",
  });
  const html = await response.text();
  if (!response.ok) throw new Error(`Bing 图片 ${response.status}`);

  const hits: ImageHit[] = [];
  const seen = new Set<string>();
  for (const match of html.matchAll(/m="(\{[^"]*?&quot;murl&quot;[^"]*?\})"/g)) {
    const raw = decodeEntities(match[1] ?? "");
    let data: Record<string, unknown>;
    try {
      data = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      continue;
    }
    const imageUrl = String(data.murl ?? "");
    if (!imageUrl || seen.has(imageUrl)) continue;
    seen.add(imageUrl);
    const w = Number(data.mw ?? 0);
    const h = Number(data.mh ?? 0);
    hits.push({
      title: cleanText(data.t ?? ""),
      imageUrl,
      pageUrl: String(data.purl ?? ""),
      size: w && h ? `${w}x${h}` : undefined,
      engine: "bing",
    });
    if (hits.length >= count) break;
  }
  return hits;
}

/** 优先百度；百度失败/空结果再回退 Bing。 */
async function searchAnyImages(query: string, count: number, signal: AbortSignal): Promise<ImageHit[]> {
  try {
    const baidu = await searchBaiduImages(query, count, signal);
    if (baidu.length > 0) return baidu;
  } catch {
    // 百度接口被限流/改版时继续走 Bing
  }
  return searchBingImages(query, count, signal);
}

/** GIF 专门路径：百度 + Bing 并查，筛出 .gif；都没有再退回静态图。 */
async function searchGifImages(
  query: string,
  count: number,
  signal: AbortSignal,
): Promise<{ hits: ImageHit[]; relaxed: boolean }> {
  for (const attempt of [`${query} gif`, query]) {
    const settled = await Promise.allSettled([
      searchBaiduImages(attempt, Math.max(30, count * 3), signal),
      searchBingImages(`${attempt} filetype:gif`, Math.max(30, count * 3), signal),
    ]);
    const merged = dedupe(
      settled.flatMap((result) => (result.status === "fulfilled" ? result.value : [])),
    ).filter((hit) => isGifUrl(hit.imageUrl));
    if (merged.length > 0) return { hits: merged.slice(0, count), relaxed: false };
  }
  const relaxed = await searchAnyImages(query, count, signal);
  return { hits: relaxed.slice(0, count), relaxed: true };
}

export const imageSearchTool: Tool = {
  schema: {
    name: "image_search",
    description:
      "搜索图片和 GIF 动图，返回可直接打开的图片直链（.gif/.png/.jpg/.webp 或图片 CDN 地址）。用户要表情包、GIF 动图、图片链接、原图时用它，而不是 web_search。中文长尾词优先走百度图片，百度不可用时回退 Bing。",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "搜索词，如「巴黎世家 西游记」「奶娃闪身步」" },
        count: { type: "number", description: "返回条数，1-20，默认 8" },
        kind: {
          type: "string",
          enum: ["gif", "any"],
          description: "gif 只找动图；any 不限格式，默认 any",
        },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },

  async run(args, ctx): Promise<ToolResult> {
    const query = String(args.query ?? "").trim();
    if (!query) return { ok: false, content: "query 不能为空" };
    const count = Math.min(20, Math.max(1, Number(args.count ?? 8)));
    const kind = String(args.kind ?? "any").toLowerCase();

    // 统一执行层通过 ctx.signal 注入超时/取消；直接调用本工具时再用 40 秒本地兜底。
    const signal = ctx.signal ?? AbortSignal.timeout(40_000);

    try {
      let hits: ImageHit[] = [];
      let relaxed = false;

      if (kind === "gif") {
        const result = await searchGifImages(query, count, signal);
        hits = rankByQuery(result.hits, query);
        relaxed = result.relaxed;
      } else {
        hits = rankByQuery(await searchAnyImages(query, count, signal), query);
      }

      if (hits.length === 0) {
        return { ok: false, content: `没有找到「${query}」的图片，换个更短或更常见的关键词再试。` };
      }

      const engines = [...new Set(hits.map((hit) => hit.engine))].join("+");
      const header = relaxed
        ? `没有找到「${query}」的 GIF 动图，以下是同名的静态图片直链（可直接打开；动图版本可在出处页面里找）：`
        : `找到 ${hits.length} 条${kind === "gif" ? " GIF" : "图片"}结果（来源: ${engines}），图片直链可直接打开：`;

      const content = [
        header,
        "（只挑最匹配的 2~3 条；标题/出处没有出现用户主体词的图不要当答案，宁可少给也不要拿无关图冒充）",
        "（这些是图片搜索的中图直链；要最大原图时，用 fetch_page 打开「出处页面」，从 IMAGES 里取 original 地址）",
        "",
        ...hits.map((hit, i) =>
          [
            `[${i + 1}] ${hit.title || "(无标题)"}`,
            `图片直链: ${hit.imageUrl}`,
            hit.size ? `尺寸: ${hit.size}` : "",
            hit.pageUrl && hit.pageUrl !== hit.imageUrl ? `出处页面: ${hit.pageUrl}` : "",
          ]
            .filter(Boolean)
            .join("\n"),
        ),
      ].join("\n\n");

      return {
        ok: true,
        content,
        meta: { count: hits.length, kind, relaxed, engines: [...new Set(hits.map((hit) => hit.engine))] },
      };
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return { ok: false, content: `图片搜索失败: ${detail}` };
    }
  },
};