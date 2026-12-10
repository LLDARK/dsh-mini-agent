/**
 * core/bench/outputs.ts —— 收集本题的产物文件。
 *
 * 协议要求：outputs 里每个 path 必须是 Runner 能读到的东西，content 必须是非空的
 * 文字简介。Runner 会逐个读原文件再上传，所以「列出目录里所有新文件」比「让模型
 * 自己报路径」可靠得多——模型经常写了文件却忘了报，或者报了个不存在的路径。
 *
 * 扫描范围严格限定在本题工作目录内；轨迹文件本身、会话目录、依赖目录一律排除。
 */
import { readdir, readFile, stat } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import type { BenchOutput } from "./results";

/** 协议上限：最多 100 个文件，原始大小合计不超过 12 MiB。 */
export const MAX_OUTPUT_FILES = 100;
export const MAX_OUTPUT_BYTES = 12 * 1024 * 1024;

const SKIP_DIRS = new Set([".git", ".harness", "node_modules", "__pycache__", ".cache", ".venv", "venv"]);
const SKIP_FILES = new Set([".ds_store", "thumbs.db", "desktop.ini"]);

export interface CollectOptions {
  /** 本题工作目录。 */
  root: string;
  /** 只收集这个时间点之后创建/修改的文件。 */
  sinceMs: number;
  /** 明确要排除的绝对路径（比如轨迹文件）。 */
  exclude?: string[];
}

function toPosix(path: string): string {
  return path.split(sep).join("/");
}

function describe(name: string, bytes: number, head: string): string {
  const size = `${bytes} 字节`;
  const text = head.replace(/\s+/g, " ").trim();
  if (!text) return `${name}（${size}）`;
  const snippet = text.length > 160 ? `${text.slice(0, 160)}…` : text;
  return `${name}（${size}）：${snippet}`;
}

/** 目录递归遍历，跳过依赖与缓存目录，返回普通文件的绝对路径。 */
async function walk(dir: string, out: string[], depth = 0): Promise<void> {
  if (depth > 6) return;
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name.toLowerCase())) continue;
      await walk(full, out, depth + 1);
      continue;
    }
    if (!entry.isFile()) continue;
    if (SKIP_FILES.has(entry.name.toLowerCase())) continue;
    out.push(full);
  }
}

/**
 * 收集本题产物。
 *
 * 排序按修改时间，保证「先写出来的」排在前面，答案文件不会被截断丢掉。
 */
export async function collectOutputs(options: CollectOptions): Promise<BenchOutput[]> {
  const excluded = new Set((options.exclude ?? []).map((path) => path.toLowerCase()));
  const files: string[] = [];
  await walk(options.root, files);

  const candidates: Array<{ abs: string; mtimeMs: number; size: number }> = [];
  for (const abs of files) {
    if (excluded.has(abs.toLowerCase())) continue;
    let info;
    try {
      info = await stat(abs);
    } catch {
      continue;
    }
    if (!info.isFile()) continue;
    // 留 2 秒冗余：文件系统时间戳精度与「开始时间」取样都可能有点抖
    if (info.mtimeMs < options.sinceMs - 2_000) continue;
    candidates.push({ abs, mtimeMs: info.mtimeMs, size: info.size });
  }

  candidates.sort((a, b) => a.mtimeMs - b.mtimeMs);

  const outputs: BenchOutput[] = [];
  let totalBytes = 0;
  for (const item of candidates) {
    if (outputs.length >= MAX_OUTPUT_FILES) break;
    if (totalBytes + item.size > MAX_OUTPUT_BYTES) continue;
    totalBytes += item.size;

    const rel = toPosix(relative(options.root, item.abs));
    let head = "";
    if (item.size > 0 && item.size <= 2 * 1024 * 1024) {
      try {
        const buffer = await readFile(item.abs);
        head = buffer.subarray(0, 400).toString("utf8");
        // 二进制文件读出来会是一堆替换符，简介里不要带
        if ((head.match(/\uFFFD/g) ?? []).length > 8) head = "";
      } catch {
        head = "";
      }
    }
    outputs.push({ path: rel, content: describe(rel, item.size, head) });
  }

  return outputs;
}

/**
 * 按「本次真正写过的文件」生成产物清单。
 *
 * 比扫描目录更精确：只收 agent 通过 write_file 落盘的文件，题目目录里本来就有
 * 的东西（Runner 预置的附件、本地调试留下的日志）一律不会混进 submissions。
 * 每个 path 必须真实存在且可读，否则直接从清单里剔除——宁可少交，不交一个读不到的。
 */
export async function describeFiles(root: string, paths: readonly string[]): Promise<BenchOutput[]> {
  const outputs: BenchOutput[] = [];
  const seen = new Set<string>();
  let totalBytes = 0;

  for (const raw of paths) {
    const rel = toPosix(raw.replace(/\\/g, "/"));
    if (!rel || seen.has(rel)) continue;
    seen.add(rel);

    const absolute = isAbsolute(raw) ? raw : join(root, rel.split("/").join(sep));
    let info;
    try {
      info = await stat(absolute);
    } catch {
      continue;
    }
    if (!info.isFile()) continue;
    if (outputs.length >= MAX_OUTPUT_FILES) break;
    if (totalBytes + info.size > MAX_OUTPUT_BYTES) continue;
    totalBytes += info.size;

    let head = "";
    if (info.size > 0 && info.size <= 2 * 1024 * 1024) {
      try {
        const buffer = await readFile(absolute);
        head = buffer.subarray(0, 400).toString("utf8");
        if ((head.match(/\uFFFD/g) ?? []).length > 8) head = "";
      } catch {
        head = "";
      }
    }
    outputs.push({ path: rel, content: describe(rel, info.size, head) });
  }

  return outputs;
}