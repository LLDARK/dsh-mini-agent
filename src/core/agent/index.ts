/**
 * core/agent/index.ts —— 门面。
 *
 * 把「会话 + 工具 + 模型 + 循环」装配成一个对象，外部（CLI、测试、将来的爬虫任务脚本）
 * 只需要 createAgent(...).run(目标)，不关心内部有几个模块。
 *
 * 默认走 **crawler 口径**：与跑分同一套工具面、预算与门禁、同一份提示词。
 * 本地交互因此成为「跑分预演」；需要旧式的宽松交互时显式传 profile: "default"。
 */
import { join } from "node:path";
import { AgentLoop, type RunResult } from "../agent-loop";
import { buildSystemPrompt } from "../system-prompt";
import { CORE_TOOLS, CRAWLER_PROFILE, createCrawlerRegistry } from "../crawler-profile";
import { DeepSeekProvider } from "../llm/client";
import { ScriptedProvider, type ScriptStep } from "../llm/scripted";
import { Session } from "../session";
import { createDefaultRegistry } from "../tools";
import type { LlmProvider } from "../types";

export type AgentProfile = "crawler" | "default";

export interface CreateAgentOptions {
  workspace?: string;
  provider?: LlmProvider;
  sessionId?: string;
  sessionDir?: string;
  maxTurns?: number;
  log?: (line: string) => void;
  /** crawler（默认）= 标准口径；default = 旧的宽松交互口径。 */
  profile?: AgentProfile;
}

export interface Agent {
  readonly session: Session;
  run(goal: string, signal?: AbortSignal): Promise<RunResult>;
}

export function createAgent(options: CreateAgentOptions = {}): Agent {
  const workspace = options.workspace ?? process.cwd();
  const sessionDir = options.sessionDir ?? join(workspace, ".harness", "sessions");
  const session = Session.open({
    id: options.sessionId,
    dir: sessionDir,
    workspace,
  });

  const profile = options.profile ?? "crawler";

  if (profile === "default") {
    const loop = new AgentLoop({
      provider: options.provider ?? createProvider("deepseek"),
      registry: createDefaultRegistry(),
      session,
      workspace,
      maxTurns: options.maxTurns,
      log: options.log,
    });
    return { session, run: (goal, signal) => loop.run(goal, signal) };
  }

  const loop = new AgentLoop({
    provider: options.provider ?? createProvider("deepseek"),
    registry: createCrawlerRegistry(),
    session,
    workspace,
    maxTurns: options.maxTurns ?? CRAWLER_PROFILE.maxTurns,
    searchBudget: CRAWLER_PROFILE.searchBudget,
    maxInputTokens: CRAWLER_PROFILE.maxInputTokens,
    keepRecentMessages: CRAWLER_PROFILE.keepRecentMessages,
    toolFreeGuard: CRAWLER_PROFILE.toolFreeGuard,
    rejectGiveUp: CRAWLER_PROFILE.rejectGiveUp,
    deliverables: CRAWLER_PROFILE.deliverables,
    progressiveTools: CRAWLER_PROFILE.progressiveTools,
    coreTools: [...CORE_TOOLS],
    log: options.log,
    // 与跑分共用同一份主体提示词（buildBenchPrompt），交互入口另加「交互模式补充」
    systemPrompt: (context) =>
      buildSystemPrompt({
        workspace,
        tools: context.tools,
        maxTurns: context.maxTurns,
        model: context.model,
        searchesUsed: context.searchesUsed,
        searchBudget: CRAWLER_PROFILE.searchBudget,
        ...(context.deadlineAt !== undefined ? { deadlineAt: context.deadlineAt } : {}),
      }),
  });

  return { session, run: (goal, signal) => loop.run(goal, signal) };
}

export function createProvider(kind: "deepseek" | "scripted", steps: ScriptStep[] = []): LlmProvider {
  return kind === "scripted" ? new ScriptedProvider(steps) : new DeepSeekProvider();
}