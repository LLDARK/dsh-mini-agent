/**
 * core/tools/registry.ts —— 工具注册表。
 *
 * 模型只看得到 schema，真正执行必须经过这里：统一做 JSON 解析、必填校验、
 * 超时/取消、异常兜底，保证「工具炸了」只会变成一条失败结果，而不会掀翻整个 agent loop。
 */
import { envInt } from "../env";
import type { JsonObject, Tool, ToolContext, ToolResult, ToolSchema } from "../types";

/** 工具执行默认超时（毫秒）。网络类工具可用 Tool.timeoutMs 单独覆盖。 */
export const DEFAULT_TOOL_TIMEOUT_MS = 20_000;
/** 覆盖默认超时的环境变量，与 KUN_TIMEOUT_MS（模型请求超时）区分。 */
export const TOOL_TIMEOUT_ENV = "KUN_TOOL_TIMEOUT_MS";

export interface ToolRegistryOptions {
  /** 所有工具的默认超时；单项工具仍可用 Tool.timeoutMs 覆盖。 */
  defaultTimeoutMs?: number;
}

type AbortCause = "timeout" | "cancelled";

export class ToolRegistry {
  private readonly tools = new Map<string, Tool>();
  private readonly defaultTimeoutMs: number;

  constructor(options: ToolRegistryOptions = {}) {
    this.defaultTimeoutMs =
      positiveMs(options.defaultTimeoutMs) ?? envInt(TOOL_TIMEOUT_ENV, DEFAULT_TOOL_TIMEOUT_MS);
  }

  register(tool: Tool): this {
    if (this.tools.has(tool.schema.name)) {
      throw new Error(`工具重名：${tool.schema.name}`);
    }
    this.tools.set(tool.schema.name, tool);
    return this;
  }

  get size(): number {
    return this.tools.size;
  }

  has(name: string): boolean {
    return this.tools.has(name);
  }

  schemas(): ToolSchema[] {
    return [...this.tools.values()].map((tool) => tool.schema);
  }

  async execute(name: string, rawArguments: string, ctx: ToolContext): Promise<ToolResult> {
    const tool = this.tools.get(name);
    if (!tool) {
      return { ok: false, content: `未知工具：${name}` };
    }

    let args: JsonObject;
    try {
      args = rawArguments.trim() ? (JSON.parse(rawArguments) as JsonObject) : {};
    } catch (error) {
      return { ok: false, content: `参数不是合法 JSON：${(error as Error).message}` };
    }

    const missing = (tool.schema.parameters.required ?? []).filter(
      (key) => args[key] === undefined || args[key] === null || args[key] === "",
    );
    if (missing.length > 0) {
      return { ok: false, content: `缺少必填参数：${missing.join(", ")}` };
    }

    try {
      return await this.runWithTimeout(tool, args, ctx);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return { ok: false, content: `工具执行失败：${detail}` };
    }
  }

  /**
   * 用「默认超时 + 上游 AbortSignal」包裹工具真正执行的 Promise。
   *
   * 到点或上游中断时只 abort 传给工具的 signal，并返回结构化失败结果；
   * 计时器与父信号监听都在 finally 里清理，避免进程挂起和监听泄漏。
   */
  private async runWithTimeout(tool: Tool, args: JsonObject, ctx: ToolContext): Promise<ToolResult> {
    const timeoutMs = positiveMs(tool.timeoutMs) ?? this.defaultTimeoutMs;
    const parent = ctx.signal;
    if (parent?.aborted) {
      return abortResult(tool.schema.name, "cancelled", timeoutMs);
    }

    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onParentAbort: (() => void) | undefined;
    let cause: AbortCause | undefined;

    const aborted = new Promise<AbortCause>((resolve) => {
      const trigger = (next: AbortCause) => {
        if (cause) return;
        cause = next;
        // 先 abort，让 fetch 等底层操作立即结束；再 resolve，让 race 返回结构化结果。
        controller.abort(next);
        resolve(next);
      };
      if (parent) {
        onParentAbort = () => trigger("cancelled");
        parent.addEventListener("abort", onParentAbort, { once: true });
      }
      timer = setTimeout(() => trigger("timeout"), timeoutMs);
    });

    const execution = Promise.resolve().then(() =>
      tool.run(args, { ...ctx, signal: controller.signal }),
    );
    // 超时/取消后工具可能仍在跑并在稍后 reject；先挂一个空 catch，避免 unhandledRejection。
    execution.catch(() => {});

    try {
      const outcome = await Promise.race([
        execution.then((result) => ({ kind: "result" as const, result })),
        aborted.then((abortCause) => ({ kind: "aborted" as const, cause: abortCause })),
      ]);
      if (outcome.kind === "aborted") {
        return abortResult(tool.schema.name, outcome.cause, timeoutMs);
      }
      return outcome.result;
    } catch (error) {
      // 工具在 abort 的同时 reject（典型是 fetch 抛 AbortError）时，仍按超时/取消收敛。
      if (cause) return abortResult(tool.schema.name, cause, timeoutMs);
      throw error;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (parent && onParentAbort) parent.removeEventListener("abort", onParentAbort);
    }
  }
}

/** 超时/取消统一收敛成现有 ToolResult 结构：ok=false + 可读原因，不抛异常。 */
function abortResult(name: string, cause: AbortCause, timeoutMs: number): ToolResult {
  if (cause === "timeout") {
    return {
      ok: false,
      content: `工具执行超时：${name} 超过 ${timeoutMs}ms 仍未返回，已中断。可以重试、换一个工具，或基于已有信息直接收尾。`,
      meta: { tool: name, timeout: true, timeoutMs },
    };
  }
  return {
    ok: false,
    content: `工具执行已取消：${name} 收到中断信号，已停止。`,
    meta: { tool: name, cancelled: true },
  };
}

function positiveMs(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;
}
