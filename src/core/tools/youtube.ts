/**
 * youtube：按频道查「播放量最高的视频」这类数据。
 *
 * YouTube 频道页是 JS 渲染的，`fetch_page` 只能拿到 cookie 同意页；
 * 官方 Data API 能直接给出客观排序，这里把它包成一个工具。
 *
 * 默认走**全量扫描**：`search.list?order=viewCount` 只覆盖搜索索引，
 * 会漏掉多年前的高播放视频（实测 @ourislandTAIWAN 就漏了真正的第一名），
 * 所以默认翻完整个上传列表再排序。`fast: true` 可退回一次请求的近似结果。
 */
import type { Tool, ToolResult } from "../types";

const API_BASE = "https://www.googleapis.com/youtube/v3";
/** 统计请求的并发上限：再高会冲断代理的 TLS 连接（实测 4 就会 ECONNRESET）。 */
const MAX_CONCURRENT = 2;
/** 上传列表最多翻多少页（每页 50，够覆盖 1 万个视频）。 */
const MAX_PAGES = 200;
const DEFAULT_MAX = 3;
const HARD_MAX = 20;

interface VideoRow {
  title: string;
  url: string;
  views: number;
  published?: string;
  description: string;
}

async function callApi(
  path: string,
  params: Record<string, string>,
  key: string,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const url = new URL(`${API_BASE}${path}`);
  for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value);
  url.searchParams.set("key", key);

  let lastError: Error | undefined;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const response = await fetch(url, { signal });
      const raw = await response.text();
      if (!response.ok) throw new Error(`YouTube API ${response.status}: ${raw.slice(0, 300)}`);
      return JSON.parse(raw) as Record<string, unknown>;
    } catch (error) {
      lastError = error as Error;
      if (signal?.aborted) break;
      await new Promise((resolve) => setTimeout(resolve, 300 * (attempt + 1)));
    }
  }
  throw lastError ?? new Error("YouTube API 调用失败");
}

/** 把 @handle / 频道 URL / UC 开头的 ID 统一成频道 ID。 */
export async function resolveChannelId(
  input: string,
  key: string,
  signal?: AbortSignal,
): Promise<{ id: string; title: string }> {
  const text = input.trim();
  if (!text) throw new Error("channel 不能为空");
  if (/^UC[\w-]{20,}$/.test(text)) return { id: text, title: "" };

  const handleMatch = /(?:youtube\.com\/)?@([\w.\-]+)/i.exec(text);
  if (handleMatch) {
    const data = await callApi("/channels", { part: "id,snippet", forHandle: `@${handleMatch[1]}` }, key, signal);
    const item = (data.items as Array<Record<string, unknown>> | undefined)?.[0];
    if (item) {
      const snippet = item.snippet as Record<string, unknown> | undefined;
      return { id: String(item.id), title: String(snippet?.title ?? "") };
    }
    throw new Error(`找不到频道 @${handleMatch[1]}`);
  }

  const idMatch = /youtube\.com\/channel\/(UC[\w-]+)/i.exec(text);
  if (idMatch) return { id: idMatch[1]!, title: "" };

  const data = await callApi("/search", { part: "snippet", q: text, type: "channel", maxResults: "1" }, key, signal);
  const item = (data.items as Array<Record<string, unknown>> | undefined)?.[0];
  const channelId = item && (item.id as Record<string, unknown> | undefined)?.channelId;
  if (!channelId) throw new Error(`找不到频道：${text}`);
  return { id: String(channelId), title: String(((item!.snippet as Record<string, unknown>) ?? {}).title ?? "") };
}

function toRows(items: Array<Record<string, unknown>>): VideoRow[] {
  return items.map((item) => {
    const snippet = (item.snippet ?? {}) as Record<string, unknown>;
    const stats = (item.statistics ?? {}) as Record<string, unknown>;
    const id = typeof item.id === "string" ? item.id : String((item.id as Record<string, unknown> | undefined)?.videoId ?? "");
    return {
      title: String(snippet.title ?? ""),
      url: `https://www.youtube.com/watch?v=${id}`,
      views: Number(stats.viewCount ?? 0),
      ...(typeof snippet.publishedAt === "string" ? { published: snippet.publishedAt.slice(0, 10) } : {}),
      description: String(snippet.description ?? "").replace(/\s+/g, " ").slice(0, 300),
    };
  });
}

/** 全量：翻完上传列表，边翻边取统计（4 路并发）。 */
async function exhaustiveRows(channelId: string, key: string, signal?: AbortSignal): Promise<VideoRow[]> {
  const channel = await callApi("/channels", { part: "contentDetails", id: channelId }, key, signal);
  const item = (channel.items as Array<Record<string, unknown>> | undefined)?.[0];
  const playlists = (item?.contentDetails as Record<string, unknown> | undefined)?.relatedPlaylists as
    | Record<string, unknown>
    | undefined;
  const uploads = String(playlists?.uploads ?? "");
  if (!uploads) return [];

  const rows: VideoRow[] = [];
  const inFlight = new Set<Promise<void>>();

  // 单批失败不能让整次查询崩掉：丢掉这一批（最多影响 50 个视频），继续跑其余的。
  const fetchStats = async (ids: string[]): Promise<void> => {
    try {
      const data = await callApi("/videos", { part: "snippet,statistics", id: ids.join(",") }, key, signal);
      rows.push(...toRows((data.items as Array<Record<string, unknown>> | undefined) ?? []));
    } catch {
      // 忽略这一批，保留其余结果
    }
  };

  /** 排队一个统计任务；并发满了就先等一个完成。 */
  const enqueue = async (ids: string[]): Promise<void> => {
    while (inFlight.size >= MAX_CONCURRENT) {
      await Promise.race(inFlight);
    }
    const task: Promise<void> = fetchStats(ids)
      .catch(() => undefined)
      .finally(() => {
        inFlight.delete(task);
      });
    inFlight.add(task);
  };

  let pageToken = "";
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const data = await callApi(
      "/playlistItems",
      { part: "contentDetails", playlistId: uploads, maxResults: "50", ...(pageToken ? { pageToken } : {}) },
      key,
      signal,
    );
    const items = (data.items as Array<Record<string, unknown>> | undefined) ?? [];
    const ids: string[] = [];
    for (const entry of items) {
      const details = entry.contentDetails as Record<string, unknown> | undefined;
      if (details?.videoId) ids.push(String(details.videoId));
    }
    if (ids.length > 0) await enqueue(ids);
    pageToken = String(data.nextPageToken ?? "");
    if (!pageToken) break;
  }

  await Promise.all(inFlight);
  return rows;
}

/** 快速：一次 search 拿候选，只适合频道不大或不追求精确时。 */
async function fastRows(channelId: string, key: string, signal?: AbortSignal): Promise<VideoRow[]> {
  const search = await callApi(
    "/search",
    { part: "snippet", channelId, order: "viewCount", type: "video", maxResults: "20" },
    key,
    signal,
  );
  const ids = ((search.items as Array<Record<string, unknown>> | undefined) ?? [])
    .map((item) => String((item.id as Record<string, unknown> | undefined)?.videoId ?? ""))
    .filter(Boolean);
  if (ids.length === 0) return [];
  const stats = await callApi("/videos", { part: "snippet,statistics", id: ids.join(",") }, key, signal);
  return toRows((stats.items as Array<Record<string, unknown>> | undefined) ?? []);
}

export const youtubeTool: Tool = {
  /** 全量扫描一个几千视频的频道要 1~2 分钟，必须覆盖默认的 20 秒。 */
  timeoutMs: 150_000,
  schema: {
    name: "youtube",
    description:
      "查询 YouTube 频道的视频数据：按播放量从高到低返回视频（播放量、标题、链接、简介摘要）。" +
      "问「某频道播放量最高的视频是什么/涉及什么领域」时必须用它——频道页需要 JS 渲染，普通抓取只能拿到 cookie 提示页。",
    parameters: {
      type: "object",
      properties: {
        channel: { type: "string", description: "频道标识：@handle（如 @NGCTaiwan）、频道 URL，或 UC 开头的频道 ID" },
        max: { type: "number", description: `返回几条，默认 ${DEFAULT_MAX}，最多 ${HARD_MAX}` },
        fast: {
          type: "boolean",
          description: "true 时只用一次搜索接口估算排序（快，但可能漏掉老视频）；默认 false＝翻完整个上传列表，结果准确",
        },
      },
      required: ["channel"],
      additionalProperties: false,
    },
  },

  async run(args, ctx): Promise<ToolResult> {
    const key = process.env.YOUTUBE_API_KEY ?? "";
    if (!key) return { ok: false, content: "未配置 YOUTUBE_API_KEY，无法查询 YouTube 数据。" };

    const input = String(args.channel ?? "").trim();
    if (!input) return { ok: false, content: "channel 不能为空" };
    const max = Math.min(HARD_MAX, Math.max(1, Number(args.max ?? DEFAULT_MAX)));
    const fast = args.fast === true;

    try {
      const resolved = await resolveChannelId(input, key, ctx.signal);
      const rows = fast
        ? await fastRows(resolved.id, key, ctx.signal)
        : await exhaustiveRows(resolved.id, key, ctx.signal);
      if (rows.length === 0) return { ok: false, content: `频道 ${input} 没有可查询的视频。` };

      rows.sort((a, b) => b.views - a.views);
      const top = rows.slice(0, max);
      const lines = top.map(
        (row, index) =>
          `${index + 1}. 播放量 ${row.views.toLocaleString()}${row.published ? ` · ${row.published}` : ""}\n` +
          `   标题：${row.title}\n` +
          `   链接：${row.url}\n` +
          `   简介：${row.description || "（无）"}`,
      );
      return {
        ok: true,
        content:
          `频道：${resolved.title || resolved.id}（${resolved.id}）\n` +
          `按播放量排序，共 ${rows.length} 个视频${fast ? "（快速模式，仅候选）" : "（全量扫描）"}，返回前 ${top.length}：\n\n` +
          lines.join("\n\n"),
      };
    } catch (error) {
      return { ok: false, content: `YouTube 查询失败：${(error as Error).message}` };
    }
  },
};