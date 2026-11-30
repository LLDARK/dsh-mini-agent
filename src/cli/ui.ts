/**
 * cli/ui.ts —— kun 的终端视觉层（可复用框架）。
 *
 * 职责：只负责「给人看」的输出——品牌 banner、分区、状态色、工具表格、agent 日志格式化。
 * 不含任何业务逻辑；换皮肤只改这个文件。所有面向用户的标签均为中文，命令名 kun 保持英文。
 */

type Color = "reset" | "bold" | "dim" | "cyan" | "green" | "yellow" | "red" | "blue" | "magenta" | "gray" | "white";

const CODE: Record<Color, string> = {
  reset: "0", bold: "1", dim: "2", cyan: "36", green: "32", yellow: "33",
  red: "31", blue: "34", magenta: "35", gray: "90", white: "97",
};

// 非 TTY（管道/重定向）或 NO_COLOR 时自动关闭颜色，避免日志里混入转义码
const COLOR_ON = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR && process.env.TERM !== "dumb";

export function paint(text: string, color: Color): string {
  return COLOR_ON ? `\u001b[${CODE[color]}m${text}\u001b[0m` : text;
}

const W = 62;
const thick = (char = "━") => char.repeat(W);

export interface BannerInfo {
  version: string;
  model: string;
  workspace: string;
  maxTurns: number;
  backends: string;
}

export function banner(info: BannerInfo): void {
  console.log("");
  console.log(paint(thick(), "cyan"));
  console.log(
    `  ${paint("◆", "magenta")}  ${paint("K U N", "bold")}  ${paint("/  dsh 核心智能体", "dim")}` +
    `  ${paint(`v${info.version}`, "gray").padStart(8)}`,
  );
  console.log(paint(thick(), "cyan"));
  const row = (key: string, value: string) =>
    console.log(`  ${paint(key.padEnd(11), "gray")}${paint(value, "white")}`);
  row("模型", info.model);
  row("工作区", info.workspace);
  row("最大轮数", String(info.maxTurns));
  row("搜索后端", info.backends);
  console.log(paint(thick(), "cyan"));
}

export function help(): void {
  console.log(paint("KUN", "bold") + paint(" — 基于 dsh core 的命令行智能体", "dim"));
  console.log("");
  console.log(paint("用法", "cyan"));
  console.log(`  ${paint("kun", "green")} ${paint('"<目标>"', "white")}              直接跑一个目标`);
  console.log(`  ${paint("kun", "green")} ${paint("--task", "yellow")} ${paint('"<目标>"', "white")}        显式写法`);
  console.log(`  ${paint("kun", "green")}                          进入交互聊天（exit 退出）`);
  console.log(`  ${paint("kun", "green")} ${paint("--help", "yellow")}                    显示帮助`);
  console.log("");
  console.log(paint("示例", "cyan"));
  console.log(`  ${paint('kun "抓取 example.com 并总结页面"', "dim")}`);
  console.log(`  ${paint('kun "搜索 DeepSeek 文档并用 web_fetch 读原文"', "dim")}`);
}

export function section(title: string): void {
  console.log("");
  console.log(paint(`━━ ${title} ` + "━".repeat(Math.max(0, W - title.length - 5)), "cyan"));
}

export function goal(text: string): void {
  console.log(`  ${paint("❯", "magenta")}  ${paint(text, "white")}`);
}

/**
 * 把一段思考压成可读的几行。
 *
 * 推理模型对简单问题也会写一长段自我检查（"要不要写文件""要不要给链接"），
 * 全铺到终端会把真正的回答挤走。所以：短思考原样显示，长思考只留头尾。
 */
export function foldThought(
  thought: string,
  options: { max?: number; head?: number; tail?: number } = {},
): string[] {
  const max = options.max ?? 4;
  const head = options.head ?? 3;
  const tail = options.tail ?? 1;
  // 中文思考里句号后面通常不带空格，所以按「行 + 中文句末标点」切，而不是按空白切。
  // 半角 ? 不参与切分：它常出现在 URL 的查询串里，切开会把链接截断。
  const parts = thought
    .split(/\n/)
    .flatMap((line) => line.match(/[^。！？!]+[。！？!]*/g) ?? [])
    .map((item) => item.trim())
    .filter(Boolean);
  if (parts.length <= max) return parts;
  const hidden = parts.length - head - tail;
  if (hidden <= 0) return parts;
  return [...parts.slice(0, head), `…（另有 ${hidden} 句推理，已折叠）`, ...parts.slice(-tail)];
}

/** 把 agent-loop 的裸日志行美化成中文：轮次 / 工具调用 / 工具结果 / 上下文。 */
export function agentLog(line: string): void {
  let m: RegExpMatchArray | null;

  // 深度思考：类似 DeepSeek C 端，灰字缩进展示
  if (line.startsWith("[reasoning] ")) {
    // 想完全静音思考过程时（只看问答），设 KUN_HIDE_THOUGHT=1
    if (process.env.KUN_HIDE_THOUGHT === "1") return;
    const thought = line.slice("[reasoning] ".length);
    console.log(`  ${paint("◈ 深度思考", "gray")}`);
    for (const part of foldThought(thought)) {
      const folded = part.startsWith("…（另有");
      console.log(`     ${paint(part, folded ? "gray" : "dim")}`);
    }
    return;
  }
  if (line.match(/^\[turn (\d+)\]\s+assistant:/)) {
    // 回答预览与末尾完整回答重复，静默（C 端只在最后给完整回答）
    return;
  }
  if ((m = line.match(/^\[turn (\d+)\]\s+(.*)$/))) {
    // 每轮的上下文预算属于调试信息，C 端不展示，静默
    return;
  }
  if ((m = line.match(/^\[tool\] (\S+) (重复调用|超出调用预算)，已拦截/))) {
    const why = m[2] === "重复调用" ? "重复调用，已跳过" : "达到检索上限，跳过";
    console.log(`  ${paint("提示", "yellow")}  ${paint(`${m[1] ?? ""} ${why}`, "yellow")}`);
    return;
  }
  if ((m = line.match(/^\[tool\] →\s+(\S+)\s+(.*)$/))) {
    console.log(`    ${paint("├─", "blue")} ${paint("调用", "blue")}  ${paint(m[1] ?? "", "cyan")} ${paint(m[2] ?? "", "dim")}`);
    return;
  }
  if ((m = line.match(/^\[tool\] ←\s+(\S+)\s+(.*)$/))) {
    const ok = (m[2] ?? "").startsWith("ok");
    const mark = ok ? paint("✓", "green") : paint("✗", "red");
    const raw = m[2] ?? "";
    // "ok 11890 字符" -> "成功 · 11890 字符"；"failed ..." -> "失败 · ..."
    const detail = ok
      ? `成功 · ${raw.slice(2).trim()}`
      : `失败 · ${raw.replace(/^failed\s*/, "")}`;
    console.log(`    ${paint("└─", "blue")} ${mark} ${paint(m[1] ?? "", "cyan")} ${paint(detail, ok ? "green" : "red")}`);
    return;
  }
  if (line.startsWith("[loop] ")) {
    // 内部自我修正（如补写文件、检索饱和催收尾）属于机制细节，C 端不展示
    if (line.includes("补一轮") || line.includes("饱和")) return;
    console.log(`  ${paint("提示", "yellow")}  ${paint(line.slice(7).replace(/停止$/, "已停止，先给出已有结论"), "yellow")}`);
    return;
  }
  if (line.startsWith("[context] ")) {
    // 上下文压缩属于内部机制，C 端不展示，静默
    return;
  }
  if ((m = line.match(/^\[session\]\s+(.*)$/))) {
    console.log(`  ${paint("会话", "gray")}  ${paint(m[1] ?? "", "dim")}`);
    return;
  }
  console.log(`  ${line}`);
}

/** 把引擎内部状态值翻译成中文，展示给用户看。 */
function reasonZh(reason: string): string {
  const map: Record<string, string> = {
    completed: "已完成",
    max_turns: "达到轮数上限",
    maxTurns: "达到轮数上限",
    error: "出错",
    aborted: "已中断",
    cancelled: "已取消",
  };
  return map[reason] ?? reason;
}

export interface ResultInfo {
  reason: string;
  turns: number;
  toolCalls: number;
  elapsed: string;
  text: string;
  files?: { path: string; url: string }[];
  links?: { label: string; url: string }[];
}

export function result(info: ResultInfo): void {
  // C 端风格：只给一个轻量的"回答"标识 + 耗时，不展示轮数/工具调用等技术统计
  console.log("");
  console.log(`  ${paint("✦ 回答", "cyan")}  ${paint(`· ${info.elapsed} 秒`, "gray")}`);
  console.log("");
  const text = info.text || "（模型未给出文字结论）";
  for (const line of text.split("\n")) {
    console.log(`  ${line}`);
  }

  // 兜底：模型写了文件却没在回答里贴链接时，这里补上可直接点击的地址
  const missing = (info.files ?? []).filter((f) => f.url && !text.includes(f.url));
  if (missing.length > 0) {
    console.log("");
    console.log(`  ${paint("打开文件", "cyan")}  ${paint("（Ctrl+点击，或复制到浏览器）", "gray")}`);
    for (const f of missing) console.log(`  ${f.url}`);
  }

  // 兜底：用户要链接却一个地址都没给时，补平台搜索入口
  if (info.links?.length) {
    console.log("");
    console.log(`  ${paint("搜索入口", "cyan")}  ${paint("（没拿到直链，点开就能找到）", "gray")}`);
    for (const l of info.links) console.log(`  ${l.label}  ${l.url}`);
  }
}

export interface ToolStat {
  name: string;
  calls: number;
  ok: number;
  failed: number;
  bytes: number;
}

export function toolTable(stats: ToolStat[]): void {
  if (stats.length === 0) return;
  section("工具调用统计");
  const cols = [
    { key: "name", title: "工具", w: 14 },
    { key: "calls", title: "调用", w: 7 },
    { key: "ok", title: "成功", w: 6 },
    { key: "failed", title: "失败", w: 8 },
    { key: "bytes", title: "字节", w: 9 },
  ] as const;
  const top = "  ┌" + cols.map((c) => "─".repeat(c.w + 2)).join("┬") + "┐";
  const mid = "  ├" + cols.map((c) => "─".repeat(c.w + 2)).join("┼") + "┤";
  const bot = "  └" + cols.map((c) => "─".repeat(c.w + 2)).join("┴") + "┘";
  console.log(paint(top, "gray"));
  console.log(paint("  │", "gray") + cols.map((c) => ` ${paint(c.title.padEnd(c.w), "cyan")} `).join(paint("│", "gray")) + paint("│", "gray"));
  console.log(paint(mid, "gray"));
  for (const s of stats) {
    const vals = [s.name, String(s.calls), String(s.ok), String(s.failed), String(s.bytes)];
    console.log(
      paint("  │", "gray") +
      vals.map((v, i) => ` ${paint(v.padEnd(cols[i]!.w), i === 3 && s.failed > 0 ? "red" : "white")} `).join(paint("│", "gray")) +
      paint("│", "gray"),
    );
  }
  console.log(paint(bot, "gray"));
}

export function sessionLine(count: number, file: string): void {
  console.log(`  ${paint("会话", "gray")}  ${paint(`${count} 条事件`, "dim")} → ${paint(file, "dim")}`);
}

export function prompt(): string {
  return paint("kun", "green") + paint(" ❯ ", "cyan");
}
