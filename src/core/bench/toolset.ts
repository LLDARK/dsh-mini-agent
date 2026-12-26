/**
 * bench/toolset.ts —— 按题面裁剪首轮核心工具。
 *
 * 工具 schema 每一轮请求都会带，少一个就少一份 token。参考
 * xinbie/ds-harness-Agent 的 toolset.ts 思路（按题面关键词选择本地工具）。
 *
 *   纯问答    → 只给 web_search + fetch_page
 *   要产物    → 再加 read_file + write_file
 *   名单/统计/表格 → 再加 crawl_site + crawl_status
 *   提到 YouTube → 再加 youtube
 *
 * 其余工具（extract_links / enumerate_list / view_image / …）仍可通过
 * load_tools 按需启用 —— 渐进披露不受影响。
 */
import { CORE_TOOLS } from "../crawler-profile";

export function selectBenchCoreTools(prompt: string): string[] {
  const wanted = new Set<string>(["web_search", "fetch_page"]);

  const wantsFiles =
    /(写入|保存|另存|导出|生成.{0,8}(文件|文档|表格|报告)|文件名|\.(txt|md|csv|json|xlsx?|pdf|docx)\b)/i.test(prompt);
  if (wantsFiles) {
    wanted.add("read_file");
    wanted.add("write_file");
  }

  const wantsCrawl =
    /(名单|列表|表格|统计|多少条|有几条|有几家|有哪些|栏目|逐.{0,6}(页|条|项)|全部.{0,6}(页|通知|条目)|所有.{0,6}(单位|通知|条目|岗位|学校|院校))/.test(
      prompt,
    );
  if (wantsCrawl) {
    wanted.add("crawl_site");
    wanted.add("crawl_status");
  }

  if (/youtube/i.test(prompt)) wanted.add("youtube");
  // 题面带图片附件（markdown 图片语法）→ 加 ocr（多模态 view_image 仍可 load_tools 启用）
  if (/!\[[^\]]*\]\(https?:\/\//.test(prompt)) {
    wanted.add("ocr");
    wanted.add("view_image"); // 图片题一开始就给，免得先 load_tools 白花一轮
  }

  // youtube 不在 CORE_TOOLS 里，但题面提到它时可以一开始就暴露
  return [...CORE_TOOLS, "youtube", "ocr", "view_image"].filter((name) => wanted.has(name));
}