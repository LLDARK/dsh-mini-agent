/**
 * scripts/bench-selftest.mjs —— 本地端到端自测：不联网、不花钱、不需要平台账号。
 *
 * 用假模型服务把整个协议跑一遍，然后逐条检查 Runner 会检查的东西：
 * 退出码、标记块成对且只有一个、JSON 三个字段、answer 非空、产物可读、
 * 轨迹是合法 jsonl（seq 连续 / turn 从 1 / time 是毫秒 / tool 记录带对象参数）。
 *
 * 用法：
 *   node scripts/bench-selftest.mjs            # 自动找 dsh.exe，找不到就用 dist/bench.mjs
 *   node scripts/bench-selftest.mjs --cmd "C:\\path\\dsh.exe"
 */
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { startMockServer } from "./mock-openai.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const PROMPT = "求 19 与 23 的和，并把结果写入 answer.txt。";
const TIMEOUT_MS = 60_000;

const problems = [];
const check = (ok, message) => {
  if (!ok) problems.push(message);
  process.stdout.write(`${ok ? "  ok  " : " FAIL "} ${message}\n`);
};

function resolveCommand() {
  const index = process.argv.indexOf("--cmd");
  if (index >= 0 && process.argv[index + 1]) {
    return { command: process.argv[index + 1], args: [] };
  }
  const exe = join(root, "dsh.exe");
  if (existsSync(exe)) return { command: exe, args: [] };
  const bundle = join(root, "dist", "bench.mjs");
  if (existsSync(bundle)) return { command: process.execPath, args: [bundle] };
  return { command: process.execPath, args: [join(root, "node_modules", "tsx", "dist", "cli.mjs"), join(root, "src", "bench.ts")] };
}

function runAgent(command, args, cwd) {
  return new Promise((resolve) => {
    const child = spawn(command, [...args, "--baseurl", mockUrl, "--key", "selftest-key", "prompt", PROMPT], {
      cwd,
      env: { ...process.env, DSH_BENCH_TASK_TIMEOUT_MS: "60000" },
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill(), TIMEOUT_MS);
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

const mock = await startMockServer({ requireAuth: true });
const mockUrl = mock.url;

const workdir = await mkdtemp(join(tmpdir(), "dsh-bench-selftest-"));
const { command, args } = resolveCommand();
process.stdout.write(`\n[selftest] 工作目录 ${workdir}\n[selftest] 启动 ${command} ${args.join(" ")}\n\n`);

let exitCode;
let stdout = "";
let stderr = "";
try {
  const output = await runAgent(command, args, workdir);
  ({ code: exitCode, stdout, stderr } = output);

  check(exitCode === 0, `退出码为 0（实际 ${exitCode}）`);
  check(!/selftest-key/.test(stdout + stderr), "输出与日志里没有临时凭据");
  // 平台要求 stdout 是 UTF-8。启动器若用控制台代码页重新编码，中文会变成非法字节，
  // Node 解码时会出现替换字符 U+FFFD —— 这类问题必须在本地就拦住。
  check(!stdout.includes("\uFFFD"), "stdout 是合法 UTF-8（没有替换字符）");
  check(!stderr.includes("\uFFFD"), "stderr 是合法 UTF-8（没有替换字符）");

  const blocks = [...stdout.matchAll(/<hb_result>([\s\S]*?)<\/hb_result>/g)];
  check(blocks.length === 1, `stdout 里恰好一个结果块（实际 ${blocks.length}）`);

  let result = null;
  if (blocks.length === 1) {
    try {
      result = JSON.parse(blocks[0][1]);
    } catch (error) {
      problems.push(`结果块不是合法 JSON：${error.message}`);
    }
  }
  check(Boolean(result), "结果块能解析成 JSON");

  if (result) {
    const keys = Object.keys(result).sort().join(",");
    check(keys === "answer,outputs,trace", `字段恰为 answer/outputs/trace（实际 ${keys}）`);
    check(typeof result.answer === "string" && result.answer.trim().length > 0, "answer 是非空字符串");
    check(result.answer === "19 与 23 的和是 42。", `中文答案原样保留（实际 "${result.answer}"）`);
    check(Array.isArray(result.outputs), "outputs 是数组");
    check(typeof result.trace === "string" && result.trace.length > 0, "trace 是绝对路径字符串");

    if (Array.isArray(result.outputs)) {
      const named = result.outputs.find((item) => String(item.path).endsWith("answer.txt"));
      check(Boolean(named), "产物里包含 answer.txt");
      if (named) {
        check(typeof named.content === "string" && named.content.trim().length > 0, "产物 content 是非空简介");
        const absolute = named.path.match(/^[a-zA-Z]:[\\/]|^\//) ? named.path : join(workdir, named.path);
        const exists = existsSync(absolute);
        check(exists, `产物的 path 可读：${named.path}`);
        if (exists) {
          const text = (await readFile(absolute, "utf8")).trim();
          check(text === "42", `产物内容正确（实际 "${text}"）`);
        }
      }
    }

    if (typeof result.trace === "string") {
      const absolute = result.trace.match(/^[a-zA-Z]:[\\/]|^\//) ? result.trace : join(workdir, result.trace);
      check(existsSync(absolute), "轨迹文件存在");
      if (existsSync(absolute)) {
        const info = await stat(absolute);
        check(info.size > 0 && info.size < 4 * 1024 * 1024, `轨迹大小合理（${info.size} 字节）`);
        const lines = (await readFile(absolute, "utf8")).split("\n").filter((line) => line.length > 0);
        check(lines.length >= 3, `轨迹至少 3 行（实际 ${lines.length}）`);
        let previousSeq = -1;
        let bad = 0;
        let sawTool = false;
        let rolesOk = true;
        for (const line of lines) {
          let record;
          try {
            record = JSON.parse(line);
          } catch {
            bad += 1;
            continue;
          }
          if (record.seq !== previousSeq + 1) bad += 1;
          previousSeq = record.seq;
          if (!Number.isFinite(record.time) || record.time < 1_000_000_000_000) bad += 1;
          if (!["system", "user", "context", "assistant", "tool"].includes(record.role)) rolesOk = false;
          if (record.role === "tool") {
            sawTool = true;
            if (typeof record.name !== "string" || !record.name) bad += 1;
            if (!record.arguments || typeof record.arguments !== "object" || Array.isArray(record.arguments)) bad += 1;
            if (typeof record.result !== "string") bad += 1;
          } else if (typeof record.content !== "string") {
            bad += 1;
          }
        }
        check(bad === 0, `轨迹每行都合格（问题行 ${bad}）`);
        check(rolesOk, "轨迹 role 都在允许集合内");
        const first = JSON.parse(lines[0]);
        check(first.role === "system" && first.turn === 0, "首条是 system / turn=0");
        check(sawTool, "轨迹里记录了工具调用");
      }
    }
  }

  check(mock.requests.length >= 2, `模型被调用了多轮（实际 ${mock.requests.length} 次）`);
  const first = mock.requests[0];
  check(Boolean(first?.tools?.length), "请求里带了工具 schema");
  check(/^Bearer selftest-key$/.test(String(first?.headers?.authorization ?? "")), "使用 --key 作为 Bearer 凭据");
} catch (error) {
  problems.push(`自测异常：${error.stack ?? error.message}`);
} finally {
  await mock.close();
  await rm(workdir, { recursive: true, force: true });
}

if (problems.length > 0) {
  process.stdout.write(`\n[selftest] 失败 ${problems.length} 项：\n`);
  for (const item of problems) process.stdout.write(`  - ${item}\n`);
  if (stderr) process.stdout.write(`\n--- stderr ---\n${stderr.slice(0, 4000)}\n`);
  if (stdout) process.stdout.write(`\n--- stdout ---\n${stdout.slice(0, 2000)}\n`);
  process.exit(1);
}

process.stdout.write("\n[selftest] 全部通过：协议、轨迹、产物都对得上。\n");