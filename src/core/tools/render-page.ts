/**
 * render_page：用系统自带的浏览器（Edge/Chrome）无头渲染页面，再取正文。
 *
 * 有些站点（知乎主页、抖音主页、YouTube 频道页）的内容完全由 JS 渲染，
 * 裸 HTTP 请求只能拿到空壳或验证页。这里直接调用本机已安装的浏览器：
 * 不需要下载 Chromium，也不用引入任何运行时依赖。
 *
 * 渲染完把 <script>/<style> 去掉，只留可见文本；同时保留页面里
 * `id="RENDER_DATA"` / `__NEXT_DATA__` 这类 JSON 状态块，那里常有接口数据。
 */
import { execFile, execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

import type { Tool, ToolResult } from "../types";

/** 持久化的浏览器配置目录：在里面登录一次，之后所有渲染都带登录态。 */
export function profileDir(): string {
  const configured = process.env.DSH_BROWSER_PROFILE;
  if (configured && configured.trim()) return configured.trim();
  const base = process.env.LOCALAPPDATA ?? process.env.USERPROFILE ?? ".";
  return join(base, "dsh-browser-profile");
}

const DEFAULT_WAIT_MS = 6000;
const HARD_WAIT_MS = 20000;

const CANDIDATES = [
  process.env.DSH_BROWSER_PATH,
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  join(process.env.LOCALAPPDATA ?? "", "Google\\Chrome\\Application\\chrome.exe"),
].filter((item): item is string => typeof item === "string" && item.length > 0);

export function findBrowser(): string | undefined {
  return CANDIDATES.find((path) => existsSync(path));
}

/** 从渲染后的 HTML 里抽链接（相对地址转绝对），供后续跟进。 */
export function collectLinks(html: string, baseUrl: string, limit = 60): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const re = /<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(html)) !== null && out.length < limit) {
    const raw = match[1]!.trim();
    if (!raw || raw.startsWith("#") || raw.startsWith("javascript:")) continue;
    let absolute: string;
    try {
      absolute = new URL(raw, baseUrl).toString();
    } catch {
      continue;
    }
    if (!/^https?:/i.test(absolute) || seen.has(absolute)) continue;
    seen.add(absolute);
    const text = match[2]!.replace(/<[^>]+>/g, " ").replace(/\\s+/g, " ").trim().slice(0, 40);
    out.push(`${text || "(无文字)"} -> ${absolute}`);
  }
  return out;
}

/** 去掉脚本、样式与标签，压成可读文本；JSON 状态块单独保留。 */
export function htmlToReadable(html: string): string {
  const stateBlocks: string[] = [];
  const stateRe = /<script[^>]+id="(RENDER_DATA|__NEXT_DATA__|js-initialData)"[^>]*>([\s\S]*?)<\/script>/gi;
  let stateMatch: RegExpExecArray | null;
  while ((stateMatch = stateRe.exec(html)) !== null) {
    let body = stateMatch[2]!.trim();
    if (/%7B|%22/i.test(body)) {
      try {
        body = decodeURIComponent(body);
      } catch {
        // 保持原样
      }
    }
    stateBlocks.push(`[${stateMatch[1]}]\n${body.slice(0, 20_000)}`);
  }

  const text = html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#(\d+);/g, (_, code: string) => String.fromCharCode(Number(code)))
    .replace(/[ \t\u00a0]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  return stateBlocks.length > 0 ? `${text}\n\n${stateBlocks.join("\n\n")}` : text;
}

function dumpDom(browser: string, url: string, waitMs: number, signal?: AbortSignal): Promise<string> {
  const profile = profileDir();
  // 平台用环境变量注入代理，浏览器不认这些变量；不显式传 --proxy-server 就会绕过
  // 平台的网络检测，Runner 会以「无法验证 HTTPS 连接」中止整题。
  const proxy = (process.env.HTTPS_PROXY ?? process.env.HTTP_PROXY ?? "").trim();
  const proxyArgs = proxy ? [`--proxy-server=${proxy}`, "--proxy-bypass-list=<local>"] : [];
  return new Promise((resolve, reject) => {
    const child = execFile(
      browser,
      [
        "--headless=new",
        "--disable-gpu",
        "--no-sandbox",
        "--no-first-run",
        "--disable-extensions",
        // 固定配置目录：知乎/抖音的登录 cookie 与 localStorage 都存在这里
        `--user-data-dir=${profile}`,
        // 站点常按 UA 屏蔽无头浏览器，这里伪装成普通 Chrome
        "--user-agent=Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
        `--virtual-time-budget=${waitMs}`,
        // 平台代理是 MITM，会替换证书；浏览器只信任系统根证书，不忽略就会 TLS 失败
        "--ignore-certificate-errors",
        ...proxyArgs,
        "--dump-dom",
        url,
      ],
      { maxBuffer: 24 * 1024 * 1024, timeout: waitMs + 15_000, windowsHide: true },
      (error, stdout) => {
        // Edge 会拉起一堆子进程，残留会拖慢/拖死后续题目：整棵树一起收掉
        if (child.pid) {
          try {
            execFileSync("taskkill", ["/F", "/T", "/PID", String(child.pid)], { windowsHide: true, stdio: "ignore" });
          } catch {
            // 进程已退出时 taskkill 会报错，忽略
          }
        }
        if (error) reject(error);
        else resolve(String(stdout));
      },
    );
    signal?.addEventListener("abort", () => child.kill(), { once: true });
  });
}

/**
 * 供 crawl_site 等其它模块复用的渲染入口：返回渲染后的完整 HTML。
 * 找不到浏览器会抛错（由调用方决定是否回退 fetch）。
 */
export async function renderHtml(url: string, waitMs = DEFAULT_WAIT_MS, signal?: AbortSignal): Promise<string> {
  const browser = findBrowser();
  if (!browser) throw new Error("找不到可用的浏览器（Edge/Chrome）。可用 DSH_BROWSER_PATH 指定可执行文件路径。");
  const clamped = Math.min(HARD_WAIT_MS, Math.max(1000, waitMs));
  return dumpDom(browser, url, clamped, signal);
}
export const renderPageTool: Tool = {
  /** 浏览器启动 + 虚拟等待，默认给 40 秒。 */
  timeoutMs: 40_000,
  schema: {
    name: "render_page",
    description:
      "用真实浏览器（本机 Edge/Chrome 无头模式）打开网页并返回渲染后的正文。" +
      "页面内容靠 JS 渲染、普通 fetch_page 只拿到空壳或「请登录/验证」提示时用它：" +
      "会复用 DSH_BROWSER_PROFILE 指向的浏览器配置（可在其中预先登录知乎/抖音等站点）：" +
      "知乎主页、抖音主页、YouTube 频道页、微博个人页等。",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string", description: "要渲染的页面地址（http/https）" },
        wait_ms: { type: "number", description: `等待 JS 执行的时间，默认 ${DEFAULT_WAIT_MS}，最多 ${HARD_WAIT_MS}` },
        max_chars: { type: "number", description: "返回正文最多多少字符，默认 12000" },
      },
      required: ["url"],
      additionalProperties: false,
    },
  },

  async run(args, ctx): Promise<ToolResult> {
    const url = String(args.url ?? "").trim();
    if (!/^https?:\/\//i.test(url)) return { ok: false, content: "url 必须是 http(s) 地址" };

    const browser = findBrowser();
    if (!browser) {
      return {
        ok: false,
        content: "找不到可用的浏览器（Edge/Chrome）。可用 DSH_BROWSER_PATH 指定可执行文件路径。",
      };
    }

    const waitMs = Math.min(HARD_WAIT_MS, Math.max(1000, Number(args.wait_ms ?? DEFAULT_WAIT_MS)));
    const maxChars = Math.min(60_000, Math.max(500, Number(args.max_chars ?? 12_000)));

    try {
      const html = await dumpDom(browser, url, waitMs, ctx.signal);
      const text = htmlToReadable(html);
      if (text.length === 0) return { ok: false, content: `渲染完成但页面为空：${url}` };
      const clipped = text.length > maxChars ? `${text.slice(0, maxChars)}\n[截断] 全文 ${text.length} 字符` : text;
      const links = collectLinks(html, url);
      const linkBlock =
        links.length > 0 ? `\n\n--- 页面链接（${links.length} 条，可用于继续跟进）---\n${links.join("\\n")}` : "";
      return { ok: true, content: `URL: ${url}\n渲染后正文 ${text.length} 字符：\n---\n${clipped}${linkBlock}` };
    } catch (error) {
      return { ok: false, content: `渲染失败：${(error as Error).message}` };
    }
  },
};