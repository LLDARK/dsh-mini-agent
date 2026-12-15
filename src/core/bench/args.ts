/**
 * core/bench/args.ts —— Harness Bench 的启动参数。
 *
 * Runner 每次启动只传六个参数（顺序固定，名称固定）：
 *
 *   <程序名> --baseurl <模型地址> --key <临时凭据> prompt "<完整提示词>"
 *
 * 这里只负责把它们解析成结构体，其余什么都不做：不读 .env、不猜默认模型、
 * 不吞掉非法输入。解析失败必须让进程以非零码退出，因为「参数不对」和
 * 「题目答错」在榜单上是两回事，前者应该立刻暴露。
 */
import { readFileSync } from "node:fs";

export interface BenchArgs {
  /** 本题的模型服务地址；请求发往 <baseUrl>/chat/completions。 */
  baseUrl: string;
  /** 本题的临时凭据；只用于 Authorization: Bearer，禁止出现在日志与轨迹里。 */
  key: string;
  /** 完整提示词，原样保留空格、引号、换行与附件链接。 */
  prompt: string;
  /** 可选：显式覆盖模型名。Runner 不传，正常走服务端默认。 */
  model?: string;
  /** 可选：轮数上限。 */
  maxTurns?: number;
}

export class BenchArgError extends Error {}

const VALUE_FLAGS = new Set(["--baseurl", "--base-url", "--key", "--model", "--max-turns", "--prompt", "--prompt-file"]);

/**
 * 解析 argv（不含 node 与脚本路径）。
 *
 * 设计取舍：不认识的位置参数一律**不**当成 prompt，prompt 只认 `prompt` 子命令
 * 或 `--prompt`。原因是 Runner 把整段提示词当**一个**参数传进来；若允许任意位置
 * 参数兜底，shell 里多写一个词就会把题目悄悄换掉，而且不会有任何报错。
 */
export function parseBenchArgs(argv: readonly string[]): BenchArgs {
  let baseUrl = "";
  let key = "";
  let prompt: string | undefined;
  let promptFile: string | undefined;
  let model: string | undefined;
  let maxTurns: number | undefined;
  const unknown: string[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    const next = argv[i + 1];

    if (arg === "prompt" || arg === "--prompt") {
      if (next === undefined) throw new BenchArgError("prompt 后面缺少提示词");
      prompt = next;
      i += 1;
      continue;
    }

    if (VALUE_FLAGS.has(arg)) {
      if (next === undefined) throw new BenchArgError(`${arg} 后面缺少取值`);
      switch (arg) {
        case "--baseurl":
        case "--base-url":
          baseUrl = next;
          break;
        case "--key":
          key = next;
          break;
        case "--model":
          model = next;
          break;
        case "--max-turns": {
          const parsed = Number(next);
          if (!Number.isFinite(parsed) || parsed <= 0) {
            throw new BenchArgError(`--max-turns 不是正整数：${next}`);
          }
          maxTurns = Math.floor(parsed);
          break;
        }
        case "--prompt-file":
          promptFile = next;
          break;
        default:
          break;
      }
      i += 1;
      continue;
    }

    if (arg.trim() === "") continue;
    unknown.push(arg);
  }

  const missing: string[] = [];
  if (!baseUrl.trim()) missing.push("--baseurl");
  if (!key.trim()) missing.push("--key");
  if (promptFile !== undefined) {
    if (prompt !== undefined) {
      throw new BenchArgError("prompt 和 --prompt-file 只能二选一");
    }
    try {
      prompt = readFileSync(promptFile, "utf8");
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new BenchArgError(`读不到提示词文件：${promptFile}（${detail}）`);
    }
    if (!prompt.trim()) throw new BenchArgError(`提示词文件为空：${promptFile}`);
  }
  if (prompt === undefined || prompt.trim() === "") missing.push('prompt "<提示词>" 或 --prompt-file <路径>');
  if (missing.length > 0) {
    throw new BenchArgError(`缺少必填参数：${missing.join("、")}`);
  }
  if (unknown.length > 0) {
    throw new BenchArgError(`无法识别的参数：${unknown.join(" ")}（提示词请用 prompt "<文本>" 传入）`);
  }

  return {
    baseUrl: baseUrl.trim().replace(/\/+$/, ""),
    key: key.trim(),
    prompt: prompt as string,
    ...(model ? { model } : {}),
    ...(maxTurns ? { maxTurns } : {}),
  };
}

/** 把临时凭据从任意字符串里抹掉：日志、轨迹、错误信息都要先过它。 */
export function redact(secret: string): (text: string) => string {
  const needle = secret.trim();
  if (!needle) return (text) => text;
  return (text) => text.split(needle).join("[REDACTED]");
}

export function benchUsage(): string {
  return [
    '用法：dsh --baseurl <模型地址> --key <临时凭据> prompt "<完整提示词>"',
    "      dsh --baseurl <模型地址> --key <临时凭据> --prompt-file <路径>",
    "",
    "  --baseurl     模型服务地址，请求发往 <地址>/chat/completions",
    "  --key         临时凭据，仅用于 Authorization: Bearer",
    "  prompt        固定的子命令，后面只接一个字符串",
    "  --prompt-file 从文件读提示词（含引号/换行时用，避免 shell 拆词）",
  ].join("\n");
}