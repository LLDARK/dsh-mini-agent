/**
 * core/llm/client.ts —— OpenAI 兼容的 Chat Completions 客户端。
 *
 * 只依赖内置 fetch，不引 SDK：请求体、tool_calls 解析、重试策略都在这里收敛，
 * 换模型（deepseek-flash=V4.1-Flash / deepseek-v4-pro / 其他 OpenAI 兼容服务）只改 baseUrl 与 model。
 *
 * 跑分模式下有两处额外要求，都在这一层解决：
 *   1) 模型名由平台决定、但 Runner 不传，所以允许给一串候选名，遇到「模型不存在」再换下一个；
 *   2) 临时凭据绝不能进日志。这里抛出的错误信息只带状态码与服务端原文，不会带请求头。
 */
import type { ChatMessage, LlmProvider, LlmReply, LlmRequest, ToolCall } from "../types";

export interface DeepSeekOptions {
  apiKey?: string;
  baseUrl?: string;
  model?: string;
  /** 候选模型名：第一个失败（服务端说没有这个模型）时按顺序换下一个。 */
  models?: string[];
  temperature?: number;
  maxRetries?: number;
  timeoutMs?: number;
}

interface RawToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

interface RawCompletion {
  choices?: Array<{
    message?: { content?: string | null; reasoning_content?: string | null; tool_calls?: RawToolCall[] };
    finish_reason?: string;
  }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number };
  error?: { message?: string };
}

/** 带状态码的 HTTP 错误：只有它能让上层区分「模型名不对」和「限流了」。 */
export class LlmHttpError extends Error {
  readonly status: number;
  readonly body: string;
  constructor(status: number, body: string) {
    super(`LLM ${status}: ${body.slice(0, 300)}`);
    this.status = status;
    this.body = body;
  }
}

export class DeepSeekProvider implements LlmProvider {
  readonly name: string;
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly models: string[];
  private readonly temperature: number;
  private readonly maxRetries: number;
  private readonly timeoutMs: number;
  /** 当前生效的候选模型下标：一旦换成功就固定下来，后续请求不重复试错。 */
  private modelIndex = 0;

  constructor(options: DeepSeekOptions = {}) {
    const apiKey = options.apiKey ?? process.env.DEEPSEEK_API_KEY ?? "";
    if (!apiKey) {
      throw new Error("缺少 DEEPSEEK_API_KEY，无法创建 DeepSeek 提供方");
    }
    this.apiKey = apiKey;
    this.baseUrl = (options.baseUrl ?? process.env.DEEPSEEK_BASE_URL ?? "https://api.deepseek.com").replace(/\/$/, "");
    const candidates = options.models?.length
      ? options.models
      : [options.model ?? process.env.DEEPSEEK_MODEL ?? "deepseek-chat"];
    this.models = [...new Set(candidates.map((name) => name.trim()).filter(Boolean))];
    this.temperature = options.temperature ?? 0.2;
    this.maxRetries = options.maxRetries ?? 2;
    // 上下文放宽后单次请求的输入变大、推理更长，90 秒容易在中途被掐断
    this.timeoutMs = options.timeoutMs ?? (Number(process.env.KUN_TIMEOUT_MS) || 180_000);
    this.name = `deepseek:${this.model}`;
  }

  get model(): string {
    return this.models[this.modelIndex] ?? this.models[0] ?? "deepseek-chat";
  }

  async chat(req: LlmRequest, signal?: AbortSignal): Promise<LlmReply> {
    let payload: RawCompletion;
    try {
      payload = await this.request(req, signal);
    } catch (error) {
      // 服务端不支持多模态时（400/415/422），去掉图片重试一次：
      // 「看不到图」也比「整题报错」强，至少还能靠文字和搜索拿分。
      // 但必须明确告诉模型图片没了，否则图片线索题会变成无图瞎猜。
      if (isImageRejected(error) && hasImages(req)) {
        payload = await this.request(withImageUnavailableNotice(stripImages(req)), signal);
      } else {
        throw error;
      }
    }
    const choice = payload.choices?.[0];
    const rawContent = choice?.message?.content ?? "";
    const rawReasoning = (choice?.message?.reasoning_content ?? "").trim();

    // 推理模型偶尔把思考直接写进 content 并用 think 包起来，甚至只留一个孤立闭合标签。
    // 不剥掉的话终端的回答里会混着半截推理和重复内容。
    const split = splitInlineReasoning(rawContent);
    const toolCalls: ToolCall[] = (choice?.message?.tool_calls ?? []).map((call) => ({
      id: call.id,
      name: call.function.name,
      arguments: call.function.arguments ?? "{}",
    }));

    return {
      text: split.text,
      toolCalls,
      reasoning: [rawReasoning, split.inlineThink].filter(Boolean).join("\n") || undefined,
      usage: {
        promptTokens: payload.usage?.prompt_tokens ?? 0,
        completionTokens: payload.usage?.completion_tokens ?? 0,
      },
    };
  }

  /** 带模型名回退的请求：只有「模型不存在」才换名，其余错误按原有重试策略处理。 */
  private async request(req: LlmRequest, signal?: AbortSignal): Promise<RawCompletion> {
    let lastError: Error | undefined;
    while (this.modelIndex < this.models.length) {
      try {
        return await this.post("/chat/completions", this.buildBody(req), signal);
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));
        if (!isUnknownModel(error) || this.modelIndex >= this.models.length - 1) throw lastError;
        this.modelIndex += 1;
      }
    }
    throw lastError ?? new Error("DeepSeek 调用失败");
  }

  private buildBody(req: LlmRequest): Record<string, unknown> {
    const body: Record<string, unknown> = {
      model: this.model,
      messages: req.messages.map(toWireMessage),
      temperature: this.temperature,
      stream: false,
    };
    // 不传 tools 时模型只能出文本——收尾阶段用它逼模型把结论说完
    if (req.tools.length > 0) {
      body.tools = req.tools.map((tool) => ({
        type: "function" as const,
        function: { name: tool.name, description: tool.description, parameters: tool.parameters },
      }));
      body.tool_choice = req.toolChoice ?? "auto";
    }
    return body;
  }

  private async post(path: string, body: unknown, signal?: AbortSignal): Promise<RawCompletion> {
    let lastError: Error | undefined;

    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      const timeout = AbortSignal.timeout(this.timeoutMs);
      const composed = signal ? AbortSignal.any([signal, timeout]) : timeout;

      try {
        const response = await fetch(`${this.baseUrl}${path}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${this.apiKey}`,
          },
          body: JSON.stringify(body),
          signal: composed,
        });

        const text = await response.text();
        const data = safeParse(text) as RawCompletion;

        if (response.ok) return data;

        // 只有限流与服务端错误值得重试，4xx 参数错误重试也没用
        const retryable = response.status === 429 || response.status >= 500;
        lastError = new LlmHttpError(
          response.status,
          data?.error?.message ?? text.slice(0, 300),
        );
        if (!retryable) throw lastError;
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));
        if (error instanceof LlmHttpError && error.status !== 429 && error.status < 500) throw error;
        if (signal?.aborted) throw lastError;
      }

      const waitMs = 500 * 2 ** attempt;
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }

    throw lastError ?? new Error("DeepSeek 调用失败");
  }
}

/** 服务端明确说「没有这个模型」时才值得换名重试。 */
function isUnknownModel(error: unknown): boolean {
  if (!(error instanceof LlmHttpError)) return false;
  if (error.status !== 400 && error.status !== 404 && error.status !== 422) return false;
  return /model/i.test(error.body);
}

/** 服务端不接受图片（多模态 content 数组）时，允许退回纯文本重试一次。 */
function isImageRejected(error: unknown): boolean {
  if (!(error instanceof LlmHttpError)) return false;
  return error.status === 400 || error.status === 415 || error.status === 422;
}

function hasImages(req: LlmRequest): boolean {
  return req.messages.some((message) => (message.imageUrls?.length ?? 0) > 0);
}

function stripImages(req: LlmRequest): LlmRequest {
  return {
    ...req,
    messages: req.messages.map((message) => {
      if (!message.imageUrls?.length) return message;
      const { imageUrls: _dropped, ...rest } = message;
      return rest;
    }),
  };
}

/** 图片被剥离时追加给模型的说明：不能假装看过图。 */
export const IMAGE_UNAVAILABLE_NOTICE =
  "（系统提示）本题附带的图片未能载入，你无法查看图片内容。" +
  "不要凭猜测回答图片里的实体、编号或文字；请明确说明缺图，" +
  "只基于可见文本作答，并把依赖图片的部分标注为无法确认。";

/**
 * 在图片被剥离后的重试请求里补一条提示。
 *
 * 追加到已有的 system 消息上，而不是新插一条 message：
 * 不改变消息条数与角色顺序，对各类 OpenAI 兼容服务端最安全。
 */
export function withImageUnavailableNotice(req: LlmRequest): LlmRequest {
  const messages = req.messages.map((message) => ({ ...message }));
  const systemIndex = messages.findIndex((message) => message.role === "system");
  if (systemIndex >= 0) {
    const system = messages[systemIndex]!;
    messages[systemIndex] = { ...system, content: `${system.content}\n\n${IMAGE_UNAVAILABLE_NOTICE}` };
  } else {
    messages.unshift({ role: "system", content: IMAGE_UNAVAILABLE_NOTICE });
  }
  return { ...req, messages };
}

/**
 * 把混在正文里的思考剥离出来。
 *
 * 推理模型偶尔不走 reasoning_content，而是直接在 content 里写 think 标签，
 * 甚至只留一个孤立的闭合标签（前面是半截推理）。这些都会原样打到终端，
 * 表现为"回答里混着一段重复的自我分析"。这里统一拆成 text + inlineThink。
 */
export function splitInlineReasoning(raw: string): { text: string; inlineThink: string } {
  const tag = "think";
  const open = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}>`, "gi");
  const inlineThink = [...raw.matchAll(open)]
    .map((match) => (match[1] ?? "").trim())
    .filter(Boolean)
    .join("\n");

  let text = raw.replace(new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?</${tag}>`, "gi"), "").trim();
  const closing = `<${"/"}${tag}>`;
  const danglingEnd = text.lastIndexOf(closing);
  if (danglingEnd >= 0) text = text.slice(danglingEnd + closing.length).trim();
  text = text.replace(new RegExp(`</?${tag}>`, "gi"), "").trim();

  return { text, inlineThink };
}

function toWireMessage(message: ChatMessage): Record<string, unknown> {
  // 带图消息走 OpenAI 兼容的多模态 content 数组；纯文本仍用字符串，兼容性最好
  const content =
    message.imageUrls && message.imageUrls.length > 0
      ? [
          { type: "text", text: message.content },
          ...message.imageUrls.map((url) => ({ type: "image_url", image_url: { url } })),
        ]
      : message.content;
  const wire: Record<string, unknown> = { role: message.role, content };
  if (message.tool_calls?.length) {
    wire.tool_calls = message.tool_calls.map((call) => ({
      id: call.id,
      type: "function",
      function: { name: call.name, arguments: call.arguments },
    }));
  }
  if (message.tool_call_id) wire.tool_call_id = message.tool_call_id;
  if (message.name) wire.name = message.name;
  return wire;
}

function safeParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
}