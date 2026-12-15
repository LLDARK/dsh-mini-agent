/**
 * bench 参数解析：--prompt-file 与既有 prompt 契约并存。
 */
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { BenchArgError, benchUsage, parseBenchArgs } from "../src/core/bench/args";

const BASE = ["--baseurl", "http://127.0.0.1:1/v1", "--key", "k"];

test("既有 prompt 子命令继续可用", () => {
  const args = parseBenchArgs([...BASE, "prompt", '含 "引号" 和\n换行的题']);
  assert.equal(args.prompt, '含 "引号" 和\n换行的题');
});

test("--prompt-file 读文件内容作为提示词", () => {
  const dir = mkdtempSync(join(tmpdir(), "prompt-file-"));
  const file = join(dir, "q.txt");
  const text = '第一行 "带引号"\n第二行';
  writeFileSync(file, text, "utf8");

  const args = parseBenchArgs([...BASE, "--prompt-file", file]);
  assert.equal(args.prompt, text);
});

test("prompt 与 --prompt-file 同时给会报错", () => {
  const dir = mkdtempSync(join(tmpdir(), "prompt-file-"));
  const file = join(dir, "q.txt");
  writeFileSync(file, "x", "utf8");

  assert.throws(() => parseBenchArgs([...BASE, "prompt", "直接给", "--prompt-file", file]), BenchArgError);
});

test("文件不存在时报清晰错误", () => {
  assert.throws(() => parseBenchArgs([...BASE, "--prompt-file", "C:/definitely/missing.txt"]), /读不到提示词文件/);
});

test("空文件报错", () => {
  const dir = mkdtempSync(join(tmpdir(), "prompt-file-"));
  const file = join(dir, "empty.txt");
  writeFileSync(file, "   \n", "utf8");
  assert.throws(() => parseBenchArgs([...BASE, "--prompt-file", file]), /提示词文件为空/);
});

test("帮助里写了 --prompt-file", () => {
  assert.match(benchUsage(), /--prompt-file/);
});