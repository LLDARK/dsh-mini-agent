/**
 * enumerate_list：把一个「列表页 + 翻页」的栏目数清楚。
 *
 * 统计类题目（"某栏目在某时间段发布了多少条"）靠模型手工翻页 + 心算很容易错：
 * 要么漏页，要么把导航链接当条目，要么日期口径搞错。这个工具把三件事做死：
 * 抽条目（锚文本 + 就近日期）→ 自动跟「下一页」→ 按关键词与日期过滤 → 返回清单。
 */
import { decodeHtml } from "./fetch-page";

import type { Tool, ToolResult } from "../types";

/** 单次最多翻 40 页，避免在超长栏目里跑飞。 */
const DEFAULT_MAX_PAGES = 30;
const HARD_MAX_PAGES = 120;
/** 一页最多收 200 条，防止把整站导航都吸进来。 */
const MAX_ITEMS_PER_PAGE = 200;
/** 一页里最多扫多少个锚：栏目页常带大量导航/侧栏链接。 */
const MAX_ANCHORS_SCANNED = 4000;

interface RawItem {
  title: string;
  url: string;
  date?: string;
}

const DATE_RE =
  /(20\d{2})\s*[-/年.]\s*(\d{1,2})\s*[-/月.]\s*(\d{1,2})\s*日?/;

function toIso(match: RegExpMatchArray): string {
  const [, y, m, d] = match;
  return `${y}-${String(Number(m)).padStart(2, "0")}-${String(Number(d)).padStart(2, "0")}`;
}

function absolute(href: string, base: string): string | undefined {
  try {
    return new URL(href, base).toString();
  } catch {
    return undefined;
  }
}

/** 从一页 HTML 里抽「链接 + 标题 + 就近日期」。 */
export function parseListPage(html: string, pageUrl: string): RawItem[] {
  const items: RawItem[] = [];
  const anchorRe = /<a\b[^>]*href\s*=\s*["']([^"'#]+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let match: RegExpExecArray | null;
  let scanned = 0;
  while ((match = anchorRe.exec(html)) !== null) {
    scanned += 1;
    if (scanned > MAX_ANCHORS_SCANNED) break;
    const href = absolute(match[1]!.trim(), pageUrl);
    if (!href || !/^https?:/i.test(href)) continue;
    const rawText = match[2]!.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    if (rawText.length < 4) continue;
    // 日期通常紧跟在标题后面，取锚标签结束后 200 字符内的第一个日期
    const tail = html.slice(match.index + match[0].length, match.index + match[0].length + 200);
    const date = DATE_RE.exec(rawText) ?? DATE_RE.exec(tail);
    // 栏目页的导航/侧栏链接没有日期，会挤掉真正的条目：列表解析只收带日期的
    if (!date) continue;
    items.push({ title: rawText, url: href, date: toIso(date) });
    if (items.length >= MAX_ITEMS_PER_PAGE) break;
  }
  return items;
}

/** 找「下一页」：优先锚文本，其次页码自增。 */
export function findNextPage(html: string, pageUrl: string): string | undefined {
  const anchorRe = /<a\b[^>]*href\s*=\s*["']([^"'#]+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let match: RegExpExecArray | null;
  while ((match = anchorRe.exec(html)) !== null) {
    const text = match[2]!.replace(/<[^>]+>/g, "").replace(/\s+/g, "").trim();
    const normalized = text.replace(/&[a-z]+;/gi, "").replace(/[>»→‹«\s]/g, "");
    if (/^(下一页|下页|next)$/i.test(normalized)) {
      return absolute(match[1]!.trim(), pageUrl);
    }
  }
  return undefined;
}

function inRange(date: string | undefined, from?: string, to?: string): boolean {
  if (!date) return false;
  if (from && date < from) return false;
  if (to && date > to) return false;
  return true;
}

export const enumerateListTool: Tool = {
  schema: {
    name: "enumerate_list",
    description:
      "把「列表页 + 翻页」的栏目逐页数清楚：自动抓每页条目（标题/链接/日期）、跟「下一页」，" +
      "并按关键词与日期范围过滤，返回完整清单和条数。" +
      "统计「某时间段内某栏目发布多少条」这类题用它，不要靠首页可见条数估算。",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string", description: "列表页 URL（第一页）" },
        match: { type: "string", description: "只统计标题/链接含这个词的条目（如「本科」）；不传则全部" },
        from: { type: "string", description: "起始日期 YYYY-MM-DD（含）" },
        to: { type: "string", description: "结束日期 YYYY-MM-DD（含）" },
        max_pages: { type: "number", description: `最多翻几页，默认 ${DEFAULT_MAX_PAGES}，上限 ${HARD_MAX_PAGES}` },
      },
      required: ["url"],
      additionalProperties: false,
    },
  },

  async run(args, ctx): Promise<ToolResult> {
    const raw = String(args.url ?? "").trim();
    if (!/^https?:\/\//i.test(raw)) return { ok: false, content: "url 必须是 http(s) 列表页地址" };
    const first: string = raw;

    const match = typeof args.match === "string" ? args.match.trim() : "";
    const from = typeof args.from === "string" ? args.from.trim() : "";
    const to = typeof args.to === "string" ? args.to.trim() : "";
    const maxPages = Math.min(HARD_MAX_PAGES, Math.max(1, Number(args.max_pages ?? DEFAULT_MAX_PAGES)));

    const seenUrls = new Set<string>();
    const collected: RawItem[] = [];
    const visited = new Set<string>();
    let pageUrl: string | undefined = first;
    let pages = 0;

    while (pageUrl && pages < maxPages && !visited.has(pageUrl)) {
      visited.add(pageUrl);
      pages += 1;
      let html: string;
      try {
        const response = await fetch(pageUrl, {
          signal: ctx.signal,
          headers: { "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/124.0" },
        });
        if (!response.ok) break;
        const buffer = Buffer.from(await response.arrayBuffer());
        html = decodeHtml(buffer, response.headers.get("content-type") ?? "").html;
      } catch {
        break;
      }

      const pageItems = parseListPage(html, pageUrl);
      for (const item of pageItems) {
        if (seenUrls.has(item.url)) continue;
        seenUrls.add(item.url);
        collected.push(item);
      }
      // 列表按时间倒序：整页都早于 from 就没必要继续翻了
      if (from && pageItems.length > 0 && pageItems.every((item) => item.date !== undefined && item.date < from)) {
        pageUrl = undefined;
        break;
      }

      pageUrl = findNextPage(html, pageUrl);
    }

    const dated = collected.filter((item) => item.date);
    const byMatch = match ? dated.filter((item) => `${item.title} ${item.url}`.includes(match)) : dated;
    const ranged = from || to ? byMatch.filter((item) => inRange(item.date, from || undefined, to || undefined)) : byMatch;

    const header = [
      `扫描页数：${pages}`,
      `抓取条目：${collected.length}（其中带日期 ${dated.length}）`,
      match ? `关键词「${match}」命中：${byMatch.length}` : "",
      from || to ? `日期范围 ${from || "…"} ~ ${to || "…"} 内：${ranged.length}` : "",
    ].filter(Boolean);

    if (ranged.length === 0) {
      return {
        ok: true,
        content: `${header.join(" · ")}\n没有符合条件的条目。若条目没有解析出日期，可改用 fetch_page 直接看页面结构。`,
      };
    }

    const lines = ranged
      .slice(0, 120)
      .map((item) => `${item.date} | ${item.title.slice(0, 80)} | ${item.url}`);
    return {
      ok: true,
      content:
        `${header.join(" · ")}\n共 ${ranged.length} 条（含首尾日期）：\n` +
        lines.join("\n") +
        (ranged.length > 120 ? `\n…（另有 ${ranged.length - 120} 条未列出）` : ""),
    };
  },
};