/**
 * core/crawler-profile.ts —— 爬虫/评测口径的统一默认值。
 *
 * 本地交互（Geass）和跑分（bench）共用同一套工具面与预算；
 * 本地跑出来的过程，就是跑分的预演；两者的差异只应该留在终端渲染与多轮包装上。
 */
import { ToolRegistry, type ToolRegistryOptions } from "./tools/registry";
import { extractLinksTool } from "./tools/extract-links";
import { fetchPageTool } from "./tools/fetch-page";
import { listDirTool, readFileTool, writeFileTool } from "./tools/fs-tools";
import { imageSearchTool } from "./tools/image-search";
import { webFetchTool } from "./tools/web-fetch";
import { enumerateListTool } from "./tools/enumerate-list";
import { crawlSiteTool, crawlStatusTool } from "./tools/crawl-site";
import { ocrTool } from "./tools/ocr";
import { viewImageTool } from "./tools/view-image";
import { renderPageTool } from "./tools/render-page";
import { youtubeTool } from "./tools/youtube";
import { webSearchTool } from "./tools/web-search";

/** 爬虫口径的默认参数。改这里，交互与跑分同时生效。 */
export const CRAWLER_PROFILE = {
  /** 单次请求最多带多少 token。 */
  maxInputTokens: 100_000,
  /** 保留最近多少条消息不折叠。 */
  keepRecentMessages: 16,
  /** 单轮任务最多几轮工具调用。 */
  maxTurns: 24,
  /** 检索类工具总预算。 */
  searchBudget: 24,
  /** 零工具事实答案打回（跑分口径；交互/爬取不发）。 */
  toolFreeGuard: false,
  /** 不接受「没找到」式收尾（跑分口径；交互/爬取不发）。 */
  rejectGiveUp: false,
  /** 交互口径：要求落盘的交付物要真落盘（跑分在 bench/run.ts 里显式关闭）。 */
  deliverables: true,
  /** 渐进式披露：先只暴露核心工具，其余通过 load_tools 按需启用。 */
  progressiveTools: true,
} as const;

/** 渐进式披露的第一层：一开始就暴露的核心工具。 */
export const CORE_TOOLS = ["web_search", "fetch_page", "crawl_site", "crawl_status", "read_file", "write_file"] as const;

/**
 * 爬虫口径的默认工具面：搜索、抓正文、抽链接、读写文件。
 *
 * 刻意不默认注册：image_search（图片搜索）、web_fetch（DeepSeek 官方抓取）、
 * list_dir（本地目录浏览）。它们仍保留在代码里，需要时显式 allow 打开。
 */
export const CRAWLER_TOOLS = ["web_search", "fetch_page", "extract_links", "write_file", "read_file", "view_image", "enumerate_list", "youtube", "crawl_site", "crawl_status", "ocr", "render_page"] as const;

export interface CrawlerRegistryOptions extends ToolRegistryOptions {
  /** 额外允许的工具（默认不暴露的那几个）。 */
  allow?: Array<"image_search" | "web_fetch" | "list_dir">;
  /**
   * 是否暴露 render_page（无头浏览器渲染）。
   * 跑分环境里它会让平台网络检测判定「无法验证 HTTPS 连接」并中止整题，
   * 所以 bench 侧显式关闭；交互模式保留。
   */
  renderPage?: boolean;
}

export function createCrawlerRegistry(options: CrawlerRegistryOptions = {}): ToolRegistry {
  const { allow = [], renderPage = true, ...registryOptions } = options;
  const registry = new ToolRegistry({ defaultTimeoutMs: 20_000, ...registryOptions })
    .register(webSearchTool)
    .register(fetchPageTool)
    .register(extractLinksTool)
    .register(writeFileTool)
    .register(readFileTool)
    .register(viewImageTool)
    .register(enumerateListTool)
    .register(youtubeTool)
    .register(crawlSiteTool)
    .register(crawlStatusTool)
    .register(ocrTool);
  if (renderPage) registry.register(renderPageTool);

  if (allow.includes("image_search")) registry.register(imageSearchTool);
  if (allow.includes("web_fetch")) registry.register(webFetchTool);
  if (allow.includes("list_dir")) registry.register(listDirTool);
  return registry;
}