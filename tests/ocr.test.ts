/**
 * ocr：图片 OCR / PDF 文字层 / 扫描版 PDF（逐页渲染后 OCR）。
 * 需要本机装 Tesseract（Windows 默认路径）与 Python(PyMuPDF/PIL/pytesseract)；没有就 skip。
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { ocrTool } from "../src/core/tools/ocr";

const TESSERACT = process.env.DSH_TESSERACT_PATH ?? "C:\\Program Files\\Tesseract-OCR\\tesseract.exe";

test("ocr：图片 / PDF 文字层 / 扫描版 PDF", async (t) => {
  if (!existsSync(TESSERACT)) {
    t.skip("Tesseract 未安装");
    return;
  }
  const ws = mkdtempSync(join(tmpdir(), "ocr-test-")).replace(/\\/g, "/");
  const script = [
    "from PIL import Image, ImageDraw",
    "im = Image.new('RGB',(600,160),'white')",
    "d = ImageDraw.Draw(im)",
    "d.text((20,40),'OCR TEST 2026 HELLO',fill='black')",
    `im.save(r'${ws}/sample.png')`,
    "import warnings; warnings.filterwarnings('ignore')",
    "import fitz",
    "doc = fitz.open(); p = doc.new_page(); p.insert_text((72,72),'PDF TEXT LAYER 12345'); doc.save(r'%s/text.pdf')",
    "doc2 = fitz.open(); p2 = doc2.new_page(); p2.insert_image(p2.rect, filename=r'%s/sample.png'); doc2.save(r'%s/scan.pdf')",
  ].join("\n").replace(/%s/g, ws);
  try {
    execFileSync("python", ["-c", script], { stdio: "ignore" });
  } catch {
    t.skip("python / PyMuPDF / PIL 不可用");
    return;
  }

  const ctx = { workspace: ws, sessionId: "t" };
  const image = await ocrTool.run({ path: "sample.png" }, ctx);
  assert.equal(image.ok, true);
  assert.match(String(image.content), /HELLO/);

  const textPdf = await ocrTool.run({ path: "text.pdf" }, ctx);
  assert.equal(textPdf.ok, true);
  assert.match(String(textPdf.content), /PDF TEXT LAYER/);

  const scanPdf = await ocrTool.run({ path: "scan.pdf" }, ctx);
  assert.equal(scanPdf.ok, true);
  assert.match(String(scanPdf.content), /HELLO/);
  assert.ok(!String(scanPdf.content).includes("warning"), "不应把 PyMuPDF 的 deprecation warning 带回结果");
});