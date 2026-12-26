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
import { spawn } from "node:child_process";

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

/** 用 PIL 裁剪并放大局部（0–1 相对坐标），返回 PNG buffer；失败返回 undefined（退回原图）。 */
function cropWithPython(file: string, crop: number[], outFile: string): Promise<Buffer | undefined> {
  const script = [
    "import sys",
    "from PIL import Image",
    "im = Image.open(sys.argv[1])",
    "w, h = im.size",
    "x0, y0, x1, y1 = [max(0.0, min(1.0, float(v))) for v in sys.argv[3:7]]",
    "box = (int(x0 * w), int(y0 * h), int(x1 * w), int(y1 * h))",
    "if box[2] - box[0] < 2 or box[3] - box[1] < 2: sys.exit(1)",
    "c = im.crop(box)",
    "scale = max(1.0, min(3.0, 1200 / max(1, c.width)))",
    "c = c.resize((int(c.width * scale), int(c.height * scale)))",
    "c.convert('RGB').save(sys.argv[2], 'PNG')",
  ].join("\n");
  return new Promise((resolve) => {
    const child = spawn(process.env.DSH_PYTHON_PATH ?? "python", ["-c", script, file, outFile, ...crop.map(String)], {
      stdio: "ignore",
      windowsHide: true,
    });
    child.on("error", () => resolve(undefined));
    child.on("close", async (code) => {
      if (code !== 0) return resolve(undefined);
      try {
        const { readFile } = await import("node:fs/promises");
        resolve(await readFile(outFile));
      } catch {
        resolve(undefined);
      }
    });
  });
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
        crop: {
          type: "array",
          items: { type: "number" },
          description:
            "可选：只看局部并放大。四个 0–1 的小数 [x0,y0,x1,y1]，相对整张图的位置（例如红圈区域）。人物/字太小看不清时用。",
        },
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
        let viewBuffer: Buffer = buffer;
        const cropArg = Array.isArray(args.crop) ? args.crop.map((v) => Number(v)) : undefined;
        if (cropArg && cropArg.length === 4 && cropArg.every((v) => Number.isFinite(v))) {
          const cropped = await cropWithPython(join(dir, name), cropArg, join(dir, `crop-${hash}.png`));
          if (cropped && cropped.byteLength > 0) {
            viewBuffer = cropped;
            notes.push(`${label} 已裁剪放大：${JSON.stringify(cropArg)}`);
          } else {
            notes.push(`${label} 裁剪失败，显示原图`);
          }
        }
        images.push(`data:${viewBuffer === buffer ? mime : "image/png"};base64,${viewBuffer.toString("base64")}`);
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