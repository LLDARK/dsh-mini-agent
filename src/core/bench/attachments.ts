/**
 * core/bench/attachments.ts —— 把题目里的附件下载成本地文件，并转成模型能看的数据。
 *
 * 跑分题里的附件有两种写法：
 *   ![附件 1](https://…/invoice.png)     图片
 *   [附件 2](https://…/items.csv)        其他文件
 * 图片必须变成多模态输入才看得见——让模型「猜图里写了什么」是必输的。
 * 所以这里先下载、校验、再转成 data URI 随消息送进模型；文件类附件留给工具去读。
 *
 * 下载失败不能拖垮整题：拿不到图就退回纯文本，并在提示里如实说明，
 * 让模型改用搜索去补，而不是假装看见了。
 */
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

/** 单张图片上限；base64 会把体积放大约 1.33 倍，4 MB 足够看清索引图又不至于撑爆请求体。 */
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_IMAGES = 3;
const DOWNLOAD_TIMEOUT_MS = 20_000;

export interface AttachmentBundle {
  /** 可直接塞进 image_url 的 data URI。 */
  images: string[];
  /** 下载失败或不是图片的附件说明，会追加到提示词末尾。 */
  notes: string[];
}

const IMAGE_MARKDOWN = /!\[([^\]]*)\]\((https?:\/\/[^\s)]+)\)/g;
const FILE_MARKDOWN = /\[([^\]]*)\]\((https?:\/\/[^\s)]+)\)/g;

function guessExtension(contentType: string, url: string): string {
  const type = contentType.toLowerCase();
  if (type.includes("png")) return "png";
  if (type.includes("jpeg") || type.includes("jpg")) return "jpg";
  if (type.includes("webp")) return "webp";
  if (type.includes("gif")) return "gif";
  if (type.includes("pdf")) return "pdf";
  if (type.includes("csv")) return "csv";
  const match = /\.([a-z0-9]{2,5})(?:[?#]|$)/i.exec(url);
  return (match?.[1] ?? "bin").toLowerCase();
}

/** 从提示词里摘出所有附件链接（去重，保持出现顺序）。 */
export function extractAttachmentLinks(prompt: string): Array<{ label: string; url: string; isImage: boolean }> {
  const seen = new Set<string>();
  const items: Array<{ label: string; url: string; isImage: boolean }> = [];

  for (const match of prompt.matchAll(IMAGE_MARKDOWN)) {
    const url = match[2] ?? "";
    if (!url || seen.has(url)) continue;
    seen.add(url);
    items.push({ label: match[1] ?? "", url, isImage: true });
  }
  for (const match of prompt.matchAll(FILE_MARKDOWN)) {
    const url = match[2] ?? "";
    if (!url || seen.has(url)) continue;
    // 图片语法已经被上面收走了，这里只补纯链接形式（含 markdown 语法没写感叹号的情况）
    seen.add(url);
    items.push({ label: match[1] ?? "", url, isImage: /\.(?:png|jpe?g|webp|gif|bmp)(?:[?#]|$)/i.test(url) });
  }
  return items;
}

/**
 * 下载图片附件。
 * 成功 → images 里是 data URI；失败 → notes 里留一句说明给模型。
 */
export async function collectImageAttachments(
  prompt: string,
  cwd: string,
  signal?: AbortSignal,
): Promise<AttachmentBundle> {
  const links = extractAttachmentLinks(prompt);
  const images: string[] = [];
  const notes: string[] = [];
  if (links.length === 0) return { images, notes };

  const dir = join(cwd, ".attachments");
  let index = 0;

  for (const link of links) {
    if (images.length >= MAX_IMAGES) break;
    index += 1;
    const timeout = AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS);
    const composed = signal ? AbortSignal.any([signal, timeout]) : timeout;

    try {
      const response = await fetch(link.url, { signal: composed, redirect: "follow" });
      if (!response.ok) {
        notes.push(`附件 ${index}（${link.label || "未命名"}）下载失败：HTTP ${response.status}。`);
        continue;
      }
      const contentType = response.headers.get("content-type") ?? "";
      const buffer = Buffer.from(await response.arrayBuffer());
      if (buffer.length > MAX_IMAGE_BYTES) {
        notes.push(`附件 ${index} 超过 ${MAX_IMAGE_BYTES} 字节，未载入。`);
        continue;
      }

      const extension = guessExtension(contentType, link.url);
      const isImage = link.isImage || contentType.toLowerCase().startsWith("image/");
      // 落盘一份：图片之外的附件（csv/pdf）留给 read_file 之类去读
      await mkdir(dir, { recursive: true });
      const local = join(dir, `attachment-${index}.${extension}`);
      await writeFile(local, buffer);

      if (!isImage) {
        // PDF 用 read_file 只会读到二进制，必须提示模型回到原链接用文档抽取
        const advice = extension === "pdf"
          ? "这是 PDF，请用 fetch_page 打开它（会自动抽取正文，max_chars 可调到 6000）"
          : "需要时用 read_file 读取";
        notes.push(`附件 ${index} 已下载（${contentType || extension}），${advice}：${local}`);
        continue;
      }
      const mime = contentType.toLowerCase().startsWith("image/") ? contentType.split(";")[0] : `image/${extension === "jpg" ? "jpeg" : extension}`;
      images.push(`data:${mime};base64,${buffer.toString("base64")}`);
    } catch (error) {
      notes.push(`附件 ${index} 下载失败：${error instanceof Error ? error.message : String(error)}。`);
    }
  }

  return { images, notes };
}