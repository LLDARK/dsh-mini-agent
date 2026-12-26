/**
 * ocr —— 本地 OCR：从图片 / PDF 里把文字抽出来。
 *
 * 用本机安装的 Tesseract（WIN：C:\Program Files\Tesseract-OCR\tesseract.exe，或 DSH_TESSERACT_PATH）。
 * 图片（png/jpg/webp/bmp/tif）直接跑 tesseract。
 * PDF 交给 Python（PyMuPDF）：
 *   - 有文字层 → 直接读文字；
 *   - 没有文字层（扫描件）→ 逐页渲染成位图再 tesseract OCR（最多 5 页）。
 *
 * 与 view_image 的分工：view_image 把图交给多模态模型「看」（读图表、数骰子）；
 * ocr 只抽文字，适合扫描版 PDF / 纯文字截图。
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";

import { createScope } from "../scope";
import type { Tool, ToolResult } from "../types";

const TESSERACT_CANDIDATES = [
  process.env.DSH_TESSERACT_PATH,
  "C:\\Program Files\\Tesseract-OCR\\tesseract.exe",
  "C:\\Program Files (x86)\\Tesseract-OCR\\tesseract.exe",
].filter((item): item is string => typeof item === "string" && item.length > 0);

function findTesseract(): string | undefined {
  return TESSERACT_CANDIDATES.find((path) => existsSync(path));
}

function findPython(): string {
  return process.env.DSH_PYTHON_PATH ?? "python";
}

const IMAGE_EXT = /\.(?:png|jpe?g|webp|bmp|tiff?|gif)$/i;
const DEFAULT_LANG = "chi_sim+eng";
const DEFAULT_MAX_CHARS = 8000;
const MAX_PDF_PAGES = 5;

const OCR_PDF_SCRIPT = [
  "import sys",
  "path, lang, tess, max_pages = sys.argv[1], sys.argv[2], sys.argv[3], int(sys.argv[4])",
  "try:",
  "    import warnings",
  "    warnings.filterwarnings(\"ignore\")",
  "    import pymupdf as fitz",
  "    import pytesseract",
  "    from PIL import Image",
  "    if tess:",
  "        pytesseract.pytesseract.tesseract_cmd = tess",
  "    doc = fitz.open(path)",
  "    out = []",
  "    for i in range(min(len(doc), max_pages)):",
  "        page = doc[i]",
  "        text = page.get_text('text').strip()",
  "        if len(text) >= 30:",
  "            out.append('[page %d]\\n%s' % (i + 1, text))",
  "        else:",
  "            pix = page.get_pixmap(dpi=180)",
  "            img = Image.frombytes('RGB', [pix.width, pix.height], pix.samples)",
  "            text = pytesseract.image_to_string(img, lang=lang).strip()",
  "            out.append('[page %d]\\n%s' % (i + 1, text))",
  "    print('\\n'.join(out))",
  "except Exception as exc:",
  "    print('OCR_PDF_ERROR: %s' % exc, file=sys.stderr)",
  "    sys.exit(1)",
].join("\n");

function runCommand(cmd: string, args: string[], timeoutMs = 90_000): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      cmd,
      args,
      { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, windowsHide: true, encoding: "utf8" },
      (error, stdout, stderr) => {
        if (error) reject(new Error(`${error.message}\n${String(stderr).slice(0, 500)}`));
        else resolve({ stdout: String(stdout), stderr: String(stderr) });
      },
    );
  });
}

function extensionOf(url: string, contentType: string): string {
  const type = contentType.toLowerCase();
  if (type.includes("png")) return "png";
  if (type.includes("jpeg") || type.includes("jpg")) return "jpg";
  if (type.includes("webp")) return "webp";
  if (type.includes("pdf")) return "pdf";
  if (type.includes("gif")) return "gif";
  if (type.includes("bmp")) return "bmp";
  if (type.includes("tiff")) return "tif";
  const ext = extname(url.split("?")[0] ?? "").replace(/^\./, "").toLowerCase();
  return ext || "bin";
}

export const ocrTool: Tool = {
  timeoutMs: 120_000,
  schema: {
    name: "ocr",
    description:
      "本地 OCR：从图片或 PDF 里提取文字（Tesseract）。图片（png/jpg/webp/bmp/tif）直接 OCR；PDF 有文字层直接读，没有文字层（扫描件）逐页渲染后 OCR（最多 5 页）。" +
      "读文字用 ocr；看图表、数物体、理解画面仍用 view_image（多模态）。需要读扫描版 PDF/纯文字截图时用它。",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "工作区内的本地文件路径（相对工作区，如 .attachments/attachment-1.pdf）" },
        url: { type: "string", description: "也可以给 http(s) 图片/PDF 链接，会自动下载后 OCR" },
        lang: { type: "string", description: "Tesseract 语言，默认 chi_sim+eng；可只给 eng" },
        max_chars: { type: "number", description: "返回文字最多多少字符，默认 8000" },
      },
      additionalProperties: false,
    },
  },

  async run(args, ctx): Promise<ToolResult> {
    const rawPath = typeof args.path === "string" ? args.path.trim() : "";
    const rawUrl = typeof args.url === "string" ? args.url.trim() : "";
    if (!rawPath && !rawUrl) return { ok: false, content: "需要 path（工作区内文件）或 url" };
    if (rawPath && rawUrl) return { ok: false, content: "path 和 url 只给一个" };

    const lang = (typeof args.lang === "string" && args.lang.trim()) || DEFAULT_LANG;
    const maxChars = Math.max(200, Math.min(30_000, Number(args.max_chars ?? DEFAULT_MAX_CHARS) || DEFAULT_MAX_CHARS));
    const tesseract = findTesseract();

    const scope = createScope(ctx.workspace);
    let filePath: string;
    let tempUrlPath: string | undefined;
    let ext: string;

    if (rawPath) {
      try {
        filePath = scope.resolve(rawPath);
      } catch (error) {
        return { ok: false, content: `path 不在工作区内：${(error as Error).message}` };
      }
      ext = extname(filePath).toLowerCase();
    } else {
      let url: URL;
      try {
        url = new URL(rawUrl);
      } catch {
        return { ok: false, content: "url 不是合法地址" };
      }
      if (url.protocol !== "https:" && url.protocol !== "http:") return { ok: false, content: "只支持 http/https" };
      try {
        const response = await fetch(url, {
          signal: ctx.signal ? AbortSignal.any([ctx.signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000),
          redirect: "follow",
        });
        if (!response.ok) return { ok: false, content: `下载失败：HTTP ${response.status}` };
        const buffer = Buffer.from(await response.arrayBuffer());
        ext = `.${extensionOf(rawUrl, response.headers.get("content-type") ?? "")}`;
        const dir = join(ctx.workspace, ".ocr-tmp");
        await mkdir(dir, { recursive: true });
        tempUrlPath = join(dir, `ocr-${Date.now()}${ext}`);
        await writeFile(tempUrlPath, buffer);
        filePath = tempUrlPath;
      } catch (error) {
        return { ok: false, content: `下载失败：${(error as Error).message}` };
      }
    }

    try {
      let text = "";
      if (IMAGE_EXT.test(ext)) {
        if (!tesseract) {
          return { ok: false, content: "找不到 Tesseract（设 DSH_TESSERACT_PATH 或安装到 C:\\Program Files\\Tesseract-OCR）" };
        }
        const { stdout } = await runCommand(tesseract, [filePath, "stdout", "-l", lang, "--psm", "3"]);
        text = stdout.trim();
      } else if (ext.toLowerCase() === ".pdf") {
        if (!tesseract) {
          return { ok: false, content: "找不到 Tesseract，PDF 扫描页 OCR 不可用（设 DSH_TESSERACT_PATH）" };
        }
        const { stdout, stderr } = await runCommand(
          findPython(),
          ["-c", OCR_PDF_SCRIPT, filePath, lang, tesseract, String(MAX_PDF_PAGES)],
          ctx.signal ? 110_000 : 110_000,
        );
        text = stdout.trim();
        if (!text && stderr.trim()) text = `〔stderr〕${stderr.trim().slice(0, 300)}`;
      } else {
        return { ok: false, content: `不支持的 OCR 文件类型：${ext || "(无扩展名)"}（支持 png/jpg/webp/bmp/tif/pdf）` };
      }

      if (!text) return { ok: true, content: `OCR 完成，但未识别出文字：${rawPath || rawUrl}` };
      const clipped = text.length > maxChars ? `${text.slice(0, maxChars)}\n…（已截断，共 ${text.length} 字符）` : text;
      return {
        ok: true,
        content: `OCR 文字（${text.length} 字符）：\n${clipped}`,
        meta: { chars: text.length, ...(rawPath ? { path: rawPath } : { url: rawUrl }) },
      };
    } catch (error) {
      return { ok: false, content: `OCR 失败：${(error as Error).message}` };
    }
  },
};
