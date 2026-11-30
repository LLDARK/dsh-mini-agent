/**
 * core/agent-loop/index.ts —— agent 主循环，harness 的心脏。
 *
 * 每一轮的固定动作：
 *   准备上下文（读事件 → 投影 → 压缩）→ 调模型 → 记事件
 *   → 有工具调用就逐个执行并回填结果 → 没有就结束。
 * 循环里不保存任何对话状态，所有状态都在 Session 的事件流里，所以随时可以中断重放。
 */
import type { LlmProvider, ToolCall } from "../types";
import { prepareContext, type PrepareOptions } from "../session/preparation";
import { buildRepairDrafts } from "../session/repair";
import { LoopGuard } from "../session/tool-history";
import { Session } from "../session";
import { buildSystemPrompt } from "../system-prompt";
import { ToolRegistry } from "../tools/registry";

export interface AgentLoopOptions {
  provider: LlmProvider;
  registry: ToolRegistry;
  session: Session;
  workspace: string;
  maxTurns?: number;
  maxInputTokens?: number;
  keepRecentMessages?: number;
  log?: (line: string) => void;
  sessionDir?: string;
}

export interface RunResult {
  text: string;
  turns: number;
  toolCalls: number;
  reason: "completed" | "max-turns" | "error";
  /** 本次运行真正落盘的文件。CLI 用它兜底输出可点击链接，不依赖模型自己在回答里写。 */
  files: WrittenFile[];
}

export interface WrittenFile {
  path: string;
  url: string;
}

export class AgentLoop {
  private readonly provider: LlmProvider;
  private readonly registry: ToolRegistry;
  private readonly session: Session;
  private readonly workspace: string;
  private readonly maxTurns: number;
  private readonly contextOptions: Omit<PrepareOptions, "systemPrompt">;
  private readonly log: (line: string) => void;
  private readonly guard: LoopGuard;

  constructor(options: AgentLoopOptions) {
    this.provider = options.provider;
    this.registry = options.registry;
    this.session = options.session;
    this.workspace = options.workspace;
    this.maxTurns = options.maxTurns ?? 6;
    this.log = options.log ?? (() => {});
    this.guard = new LoopGuard(2);
    this.contextOptions = {
      maxInputTokens: options.maxInputTokens ?? 12_000,
      keepRecentMessages: options.keepRecentMessages ?? 12,
      foldToolResultChars: 800,
    };
  }

  async run(goal: string): Promise<RunResult> {
    if (this.session.filter("session.start").length === 0) {
      this.session.append({
        type: "session.start",
        goal,
        model: this.provider.name,
        workspace: this.workspace,
      });
    }
    this.session.append({ type: "user.message", text: goal });

    let turns = 0;
    let toolCalls = 0;
    let lastText = "";
    const files: WrittenFile[] = [];
    // 用户明确要「生成文件/能直接打开的链接」时，模型常常只回一段文字就收工。
    // 这里记下意图，若它真没落盘就补一轮，避免"说了保存却没有文件、也点不开"。
    const wantsFile = wantsFileOutput(goal);
    let nudged = false;

    try {
      for (let turn = 1; turn <= this.maxTurns; turn += 1) {
        turns = turn;
        this.repairIfNeeded();

        const prepared = this.prepare();
        this.log(
          `[turn ${turn}] context ${prepared.messages.length} 条消息 / ~${prepared.estimatedTokens} tokens`,
        );

        const reply = await this.provider.chat({
          messages: prepared.messages,
          tools: this.registry.schemas(),
        });

        this.session.append({
          type: "assistant.message",
          text: reply.text,
          toolCalls: reply.toolCalls,
        });
        lastText = reply.text;

        // 思考过程单独输出，UI 层会渲染成灰色"深度思考"块（类似 DeepSeek C 端）
        if (reply.reasoning) this.log(`[reasoning] ${reply.reasoning}`);
        if (reply.text) this.log(`[turn ${turn}] assistant: ${clip(reply.text, 160)}`);

        if (reply.toolCalls.length === 0) {
          if (wantsFile && files.length === 0 && !nudged) {
            nudged = true;
            this.session.append({
              type: "user.message",
              text: "（系统提示）用户要求生成文件，但你还没有调用 write_file。现在必须调用 write_file 把内容写入文件；写完后在回答里先用两三句话说明文件里写了什么，再单独一行给出工具返回的 file:// 链接。不要说「已保存」却不给文件。",
            });
            this.log("[loop] 该任务要求产出文件，补一轮强制落盘");
            turn -= 1; // 这一轮不算数，把机会还给模型
            continue;
          }
          this.session.append({ type: "turn.end", reason: "completed", turns });
          return { text: reply.text, turns, toolCalls, reason: "completed", files };
        }

        for (const call of reply.toolCalls) {
          await this.executeTool(call, files);
          toolCalls += 1;
        }
      }

      this.session.append({ type: "turn.end", reason: "max-turns", turns });
      this.log(`[loop] 达到最大轮数 ${this.maxTurns}，停止`);

      // 轮数全花在调工具上时，模型可能一个字都没留下。补一次「不许用工具」的收尾，
      // 免得用户只看到空白或"模型未给出文字结论"。
      const lastAssistant = this.session.filter("assistant.message").at(-1);
      if (!String(lastAssistant?.text ?? "").trim()) {
        try {
          this.log("[loop] 补一轮收尾");
          const prepared = this.prepare();
          const final = await this.provider.chat({
            messages: [
              ...prepared.messages,
              {
                role: "user",
                content:
                  "（系统提示）轮数已用尽，不要再用工具。立即根据上面已经拿到的结果直接回答用户：把有用的信息讲清楚；凡是已经拿到的链接，一行一个原样列出。",
              },
            ],
            tools: [],
          });
          if (final.reasoning) this.log(`[reasoning] ${final.reasoning}`);
          if (final.text.trim()) {
            lastText = final.text;
            this.session.append({ type: "assistant.message", text: final.text, toolCalls: [] });
          }
        } catch (error) {
          this.log(`[loop] 收尾失败：${error instanceof Error ? error.message : String(error)}`);
        }
      }

      return { text: lastText, turns, toolCalls, reason: "max-turns", files };
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      this.session.append({ type: "turn.end", reason: "error", turns, detail });
      return { text: lastText, turns, toolCalls, reason: "error", files };
    }
  }

  /** 投影 + 预算检查；真的丢了消息才写一条 context.compacted，避免事件流被噪声塞满。 */
  private prepare(): ReturnType<typeof prepareContext> {
    const systemPrompt = buildSystemPrompt({
      workspace: this.workspace,
      tools: this.registry.schemas(),
      maxTurns: this.maxTurns,
      model: this.provider.name,
    });

    const prepared = prepareContext(this.session.all, { systemPrompt, ...this.contextOptions });

    if (prepared.droppedMessages > 0) {
      this.session.append({
        type: "context.compacted",
        dropped: prepared.droppedMessages,
        note: `折叠 ${prepared.foldedMessages} 条工具结果，丢弃 ${prepared.droppedMessages} 条最老消息`,
      });
      this.log(`[context] 压缩：丢弃 ${prepared.droppedMessages} 条历史消息`);
    }

    return prepared;
  }

  private repairIfNeeded(): void {
    const drafts = buildRepairDrafts(this.session.all);
    for (const draft of drafts) {
      this.session.append(draft);
      this.log(`[repair] 补齐悬空工具调用 ${draft.callId}（${draft.name}）`);
    }
  }

  private async executeTool(call: ToolCall, files: WrittenFile[]): Promise<void> {
    if (this.guard.observe(call)) {
      const content = `[loop-guard] 检测到重复调用：${call.name} 参数与上一轮完全相同，本次跳过。请换一种做法或直接给出结论。`;
      this.session.append({ type: "tool.result", callId: call.id, name: call.name, ok: false, content });
      this.log(`[tool] ${call.name} 重复调用，已拦截`);
      return;
    }

    this.log(`[tool] → ${call.name} ${summarizeArgs(call.name, call.arguments)}`);
    const result = await this.registry.execute(call.name, call.arguments, {
      workspace: this.workspace,
      sessionId: this.session.id,
    });

    // 写文件成功就把可直接点击的链接记下来，最后由 CLI 兜底展示
    if (call.name === "write_file" && result.ok) {
      const url = String(result.meta?.url ?? "");
      if (url) files.push({ path: String(result.meta?.path ?? ""), url });
    }

    this.session.append({
      type: "tool.result",
      callId: call.id,
      name: call.name,
      ok: result.ok,
      content: result.content,
    });
    this.log(`[tool] ← ${call.name} ${result.ok ? "ok" : "failed"} ${result.content.length} 字符`);
  }
}

function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

/**
 * 目标里是否明确要求产出文件。
 * 命中时若模型只回了文字没落盘，run() 会补一轮强制写文件，避免"说已保存却没有文件"。
 */
function wantsFileOutput(goal: string): boolean {
  return /(保存|写入|存成|存为|导出|落盘|整理成(?:一份)?(?:文件|文档|笔记|报告|清单)|生成(?:一份)?(?:文件|文档|笔记|报告)|(?:能|可以)直接(?:打开|点开)的?(?:链接|文件|网址)|save\s+(?:it\s+)?(?:to|as)|write\s+(?:it\s+)?to)/i.test(
    goal,
  );
}

/** 工具参数摘要：长内容写文件只显示路径+字数，避免整段正文刷屏终端。 */
function summarizeArgs(name: string, raw: string): string {
  let args: Record<string, unknown>;
  try {
    args = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return clip(raw, 80);
  }
  if (name === "write_file") {
    const path = String(args.path ?? "");
    const content = String(args.content ?? "");
    return `${path}（${content.length} 字）`;
  }
  if (name === "web_fetch") {
    return String(args.url ?? "");
  }
  if (name === "web_search") {
    return `query="${String(args.query ?? "")}" count=${String(args.count ?? 5)}`;
  }
  return clip(raw, 80);
}
