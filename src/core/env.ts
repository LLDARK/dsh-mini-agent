/**
 * core/env.ts —— 极简 .env 加载器，不引入第三方依赖。
 *
 * 服务器上的密钥放在项目根目录的 .env 里（已加入 .gitignore），
 * 启动时把键值写入 process.env，供 LLM 适配器与联网工具共用。
 */
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

/**
 * 读取正整数型环境变量（如轮数、上下文预算）。
 * 缺失、非法或非正数时回退到 fallback，避免一个手滑的值把循环卡死。
 */
export function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

export function loadEnv(file = ".env", cwd = process.cwd()): void {
  const path = resolve(cwd, file);
  if (!existsSync(path)) return;

  for (const rawLine of readFileSync(path, "utf8").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq < 1) continue;

    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    // .env 的值优先：避免残留的同名环境变量（如旧 key）覆盖掉项目配置
    if (key) {
      process.env[key] = value;
    }
  }
}
