/**
 * core/tools/image-search.ts —— 图片 / GIF 直链搜索。
 *
 * 普通 web_search 只返回网页，模型拿不到「可以直接打开的图片地址」，
 * 于是用户要 gif 时它只能描述一堆文字。这里直接抓 Bing 图片搜索的结果页，
 * 解析每条结果的 murl（原图地址），让模型能把 gif / png 的直链原样交出去。
 */
import type { Tool, ToolResult } from "../types";

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";

interface ImageHit {
  title: string;
  imageUrl: string;
  pageUrl: string;
  size?: string;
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

/** 抓 Bing 图片搜索结果页，解析 `m="{...murl...}"` 里的原图地址。 */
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
      title: String(data.t ?? "").trim(),
      imageUrl,
      pageUrl: String(data.purl ?? ""),
      size: w && h ? `${w}x${h}` : undefined,
    });
    if (hits.length >= count) break;
  }
  return hits;
}

export const imageSearchTool: Tool = {
  schema: {
    name: "image_search",
    description:
      "搜索图片和 GIF 动图，返回可直接打开的图片直链（.gif/.png/.jpg 地址）。用户要表情包、GIF 动图、图片的链接时用它，而不是 web_search。",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "搜索词，如「奶娃闪身步」" },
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

    // gif 模式：先用 filetype 限定，拿不到再退回普通图片搜索里筛 .gif
    const timeout = AbortSignal.timeout(40_000);
    const signal = ctx.signal ? AbortSignal.any([ctx.signal, timeout]) : timeout;

    try {
      let hits: ImageHit[] = [];
      let relaxed = false;

      if (kind === "gif") {
        // 生僻词加 filetype 往往直接空手，逐级放宽：filetype → 原词 → 原词+gif
        for (const attempt of [`${query} filetype:gif`, query, `${query} gif`]) {
          const raw = await searchBingImages(attempt, count * 3, signal);
          const gifs = raw.filter((hit) => /\.gif(\?|$)/i.test(hit.imageUrl));
          if (gifs.length > 0) {
            hits = gifs.slice(0, count);
            break;
          }
        }
        // 一条动图都没有时退回静态图：给能打开的地址，也好过让用户什么都点不到
        if (hits.length === 0) {
          relaxed = true;
          hits = (await searchBingImages(query, count, signal)).slice(0, count);
        }
      } else {
        hits = (await searchBingImages(query, count, signal)).slice(0, count);
      }

      if (hits.length === 0) {
        return { ok: false, content: `没有找到「${query}」的图片，换个更短或更常见的关键词再试。` };
      }

      const header = relaxed
        ? `没有找到「${query}」的 GIF 动图，以下是同名的静态图片直链（可直接打开；动图版本可在出处页面里找）：`
        : `找到 ${hits.length} 条${kind === "gif" ? " GIF" : "图片"}结果，图片直链可直接打开：`;

      const content = [
        header,
        "（给用户时只挑最匹配的 2~3 条，不要把这些结果全部列出来）",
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

      return { ok: true, content, meta: { count: hits.length, kind, relaxed } };
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return { ok: false, content: `图片搜索失败: ${detail}` };
    }
  },
};
