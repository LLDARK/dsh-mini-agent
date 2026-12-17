/**
 * view_image：把网页里的图片真正交给模型看。
 *
 * `fetch_page` 只能返回图片的链接列表，图表里的数值、截图里的文字都读不到。
 * 这个工具把图片下载下来，通过 ToolResult.meta.images 交给主循环，
 * 由循环在下一轮以「图片消息」的形式提供给模型。
 */
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";

import type { Tool, ToolResult } from "../types";

/** 单张图片上限 4MB：再大既拖慢请求，也可能被模型接口拒绝。 */
const MAX_BYTES = 4 * 1024 * 1024;
/** 一次最多看 3 张，避免把上下文塞满。 */
const MAX_IMAGES = 3;

const EXT_BY_MIME: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
};

function toArray(raw: unknown): string[] {
  if (typeof raw === "string") return [raw];
  if (Array.isArray(raw)) return raw.filter((item): item is string => typeof item === "string");
  return [];
}

export const viewImageTool: Tool = {
  schema: {
    name: "view_image",
    description:
      "打开网页里的一张图片并真正看到它（返回给模型的是图片本身，不是链接）。" +
      "网页上只有图片形式的图表、截图、表格照片时用它：先 fetch_page 拿到 IMAGES 列表，再挑相关的那张调这里。",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string", description: "图片直链（http/https 或 data: URI）" },
        urls: { type: "array", items: { type: "string" }, description: "多张图片直链，最多 3 张" },
        note: { type: "string", description: "想从图里读什么（可选），会一并告诉模型" },
      },
      additionalProperties: false,
    },
  },

  async run(args, ctx): Promise<ToolResult> {
    const urls = [...toArray(args.url), ...toArray(args.urls)].slice(0, MAX_IMAGES);
    if (urls.length === 0) return { ok: false, content: "url 不能为空" };

    const dir = join(ctx.workspace, ".attachments");
    const images: string[] = [];
    const notes: string[] = [];

    for (const [index, url] of urls.entries()) {
      const label = `第 ${index + 1} 张`;
      if (!/^(https?:\/\/|data:image\/)/i.test(url)) {
        notes.push(`${label} 跳过：不是 http(s)/data 图片地址`);
        continue;
      }
      try {
        if (url.startsWith("data:image/")) {
          const comma = url.indexOf(",");
          if (comma < 0 || url.length - comma > MAX_BYTES) {
            notes.push(`${label} 跳过：data URI 无效或过大`);
            continue;
          }
          images.push(url);
          continue;
        }

        const response = await fetch(url, {
          signal: ctx.signal,
          headers: { accept: "image/*" },
        });
        if (!response.ok) {
          notes.push(`${label} 下载失败：HTTP ${response.status}`);
          continue;
        }
        const mime = (response.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
        if (!EXT_BY_MIME[mime]) {
          notes.push(`${label} 跳过：不是图片（content-type=${mime || "未知"}）`);
          continue;
        }
        const buffer = Buffer.from(await response.arrayBuffer());
        if (buffer.byteLength > MAX_BYTES) {
          notes.push(`${label} 跳过：图片过大（${Math.round(buffer.byteLength / 1024)}KB）`);
          continue;
        }

        await mkdir(dir, { recursive: true });
        const hash = createHash("sha256").update(buffer).digest("hex").slice(0, 16);
        const name = `${hash}${EXT_BY_MIME[mime]}`;
        await writeFile(join(dir, name), buffer);
        images.push(`data:${mime};base64,${buffer.toString("base64")}`);
        notes.push(`${label} 已加载：${url.length > 120 ? url.slice(0, 120) + "…" : url}（${Math.round(buffer.byteLength / 1024)}KB，${extname(name)}）`);
      } catch (error) {
        notes.push(`${label} 下载失败：${(error as Error).message}`);
      }
    }

    if (images.length === 0) {
      return { ok: false, content: `未能加载任何图片。\n${notes.join("\n")}` };
    }

    const note = typeof args.note === "string" && args.note.trim() ? `\n关注点：${args.note.trim()}` : "";
    return {
      ok: true,
      content: `已加载 ${images.length} 张图片，下一轮会以图片形式提供给你。\n${notes.join("\n")}${note}`,
      meta: { images },
    };
  },
};