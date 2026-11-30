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

/** 把 agent-loop 的裸日志行美化成中文：轮次 / 工具调用 / 工具结果 / 上下文。 */
export function agentLog(line: string): void {
  let m: RegExpMatchArray | null;

  if ((m = line.match(/^\[turn (\d+)\]\s+assistant:\s*(.*)$/))) {
    console.log(`  ${paint(`第 ${m[1] ?? ""} 轮`, "cyan")}  ${paint("助手", "green")}  ${m[2] ?? ""}`);
    return;
  }
  if ((m = line.match(/^\[turn (\d+)\]\s+(.*)$/))) {
    // "context 2 条消息 / ~664 tokens" -> "上下文 2 条消息 / ~664 词元"
    const detail = (m[2] ?? "").replace(/^context\b/, "上下文").replace(/\btokens\b/g, "词元");
    console.log(`  ${paint(`第 ${m[1] ?? ""} 轮`, "cyan")}  ${paint(detail, "dim")}`);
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
  if ((m = line.match(/^\[context\]\s+(.*)$/))) {
    console.log(`  ${paint("上下文", "yellow")}  ${paint(m[1] ?? "", "dim")}`);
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
}

export function result(info: ResultInfo): void {
  section("结果");
  const ok = info.reason === "completed";
  const mark = ok ? paint("✓", "green") : paint("!", "yellow");
  console.log(
    `  ${mark} ${paint(reasonZh(info.reason), ok ? "green" : "yellow")}  ` +
    paint(`· ${info.turns} 轮 · ${info.toolCalls} 次工具调用 · ${info.elapsed} 秒`, "gray"),
  );
  console.log("");
  for (const line of (info.text || "（模型未给出文字结论）").split("\n")) {
    console.log(`  ${line}`);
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
