/**
 * core/system-prompt/index.ts —— 系统提示词组装。
 *
 * 与跑分共用同一份主体口径（buildBenchPrompt）：工作流程、取证规则、交付格式、
 * 预算说明都一致。这里只在末尾追加「交互模式补充」——聊天入口才需要的交付细节
 * （文件/链接/图片的落盘与给法）。
 *
 * 提示词不是写死的常量，而是由运行期事实拼出来：工作区在哪、有哪些工具、最多几轮、
 * 今天是几号。工具清单直接从注册表生成，新增工具不用再回来改提示词。
 */
import type { ToolSchema } from "../types";
import { buildBenchPrompt } from "../bench/prompt";

export interface SystemPromptOptions {
  workspace: string;
  tools: ToolSchema[];
  maxTurns: number;
  model: string;
  searchesUsed?: number;
  searchBudget?: number;
  deadlineAt?: number;
}

/** 交互入口才需要、而跑分不需要的交付细节。 */
const INTERACTIVE_EXTRAS: readonly string[] = [
  "## 交互模式补充",
  "- 用户是对话方：按用户要的形态交付结论；闲聊或非事实类请求直接回应，不必检索。",
  "- 写文件：只有用户明确要求保存 / 写入 / 存成文件或要「能直接打开的链接/文件」时才调用 write_file 落盘，其余情况不写文件、不提路径。",
  "- 用户明确要链接或路径时必须给完整地址：裸链接单独一行（如 https://… 或 file:///C:/路径/a.md），不要用 markdown 的 [文字](链接) 包装，也不要只给相对路径。",
  "- 用户要「原视频」「出处」「链接」「地址」时，必须至少给一个能点开的地址：拿到直链就给直链；拿不到直链才给对应平台的搜索页（如 `https://<平台域名>/search?keyword=<关键词>`）。",
  "- 图片类请求：先用 image_search 找图；最终必须给出至少一条真实图片直链（.jpg/.jpeg/.png/.gif/.webp，或图片 CDN 地址），平台首页 / 搜索页不算；找不到就说「没有找到可用的原图直链」。",
  "- 一条回复里最多给 3 个地址（用户明确要「全部」「完整列表」时除外）。",
  "- 用中文思考；回复语言与用户一致。",
];

export function buildSystemPrompt(options: SystemPromptOptions): string {
  const base = buildBenchPrompt({
    workspace: options.workspace,
    tools: options.tools,
    maxTurns: options.maxTurns,
    model: options.model,
    ...(options.searchesUsed !== undefined ? { searchesUsed: options.searchesUsed } : {}),
    ...(options.searchBudget !== undefined ? { searchBudget: options.searchBudget } : {}),
    ...(options.deadlineAt !== undefined ? { deadlineAt: options.deadlineAt } : {}),
  });
  return [base, "", ...INTERACTIVE_EXTRAS].join("\n");
}