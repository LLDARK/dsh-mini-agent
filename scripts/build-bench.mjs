/**
 * scripts/build-bench.mjs —— 把 src/bench.ts 打包成单文件 dist/bench.mjs。
 *
 * 为什么要打包：跑分时每题都是冷启动，tsx 要先加载 loader、再 on-the-fly 转译
 * 十几个模块，光启动就要几百毫秒；esbuild 打包后是一个 200KB 的 .mjs，
 * node 直接执行，启动稳定在 50ms 量级。180 秒预算里这点时间不算多，
 * 但「少一个环节」意味着少一处可能失效的东西。
 */
import { build } from "esbuild";
import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outfile = join(root, "dist", "bench.mjs");

await mkdir(dirname(outfile), { recursive: true });
await build({
  entryPoints: [join(root, "src", "bench.ts")],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node18",
  outfile,
  sourcemap: false,
  legalComments: "none",
  logLevel: "warning",
  banner: { js: "// dsh —— Harness Bench 无头入口（由 scripts/build-bench.mjs 生成，勿手改）" },
});

process.stdout.write(`[bench:build] 已生成 ${outfile}\n`);