/**
 * bench:audit 判定逻辑回归。
 *
 * 关键原则：「机制正常工作」不能判成「过程有缺口」——
 * 打回后修正了就是 pass（记 nudge_applied），站点已熔断就是 pass（记 host_circuit_open）。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

interface Ev {
  type: string;
  [key: string]: unknown;
}

function runAudit(events: Ev[]): { verdict: string; flags: Record<string, unknown>; hardFails: string[] } {
  const dir = mkdtempSync(join(tmpdir(), "audit-case-"));
  const file = join(dir, "s_test.jsonl");
  const lines = events.map((event, i) =>
    JSON.stringify({ seq: i + 1, ts: new Date(1_700_000_000_000 + i * 1000).toISOString(), ...event }),
  );
  writeFileSync(file, lines.join("\n") + "\n", "utf8");

  const result = spawnSync(process.execPath, ["scripts/bench-audit.mjs", file], { encoding: "utf8" });
  assert.equal(result.status, 0, `audit 应正常退出：${result.stderr}`);
  return JSON.parse(readFileSync(join(dir, "audit.json"), "utf8"));
}

function search(id: string, content = "URL: https://e.example/a\n摘要：某事实 1027"): Ev {
  return { type: "assistant.message", text: "", toolCalls: [{ id, name: "web_search", arguments: '{"query":"q"}' }] };
}

test("打回触发但后续修正 → pass + nudge_applied", () => {
  const { verdict, flags } = runAudit([
    { type: "user.message", text: "查一个事实" },
    search("c1"),
    { type: "tool.result", callId: "c1", name: "web_search", ok: true, content: "URL: https://e.example/a\n摘要：1027" },
    {
      type: "user.message",
      text: "（系统提示）你本次没有调用任何检索工具，不能直接凭记忆给出事实答案。",
      origin: "system",
    },
    { type: "assistant.message", text: "", toolCalls: [{ id: "c2", name: "fetch_page", arguments: '{"url":"https://e.example/a"}' }] },
    { type: "tool.result", callId: "c2", name: "fetch_page", ok: true, content: "正文：1027 与 ronna" },
    { type: "assistant.message", text: "答案是 1027，对应 ronna。", toolCalls: [] },
  ]);
  assert.equal(verdict, "pass");
  assert.equal(flags.nudge_applied, true);
});

test("同站连续失败且不再重试 → pass + host_circuit_open", () => {
  const { verdict, flags } = runAudit([
    { type: "user.message", text: "查一个事实" },
    search("c1"),
    { type: "tool.result", callId: "c1", name: "web_search", ok: true, content: "URL: https://dead.example/x\n摘要：1027" },
    { type: "assistant.message", text: "", toolCalls: [{ id: "f1", name: "fetch_page", arguments: '{"url":"https://dead.example/x"}' }] },
    { type: "tool.result", callId: "f1", name: "fetch_page", ok: false, content: "STATUS: 403" },
    { type: "assistant.message", text: "", toolCalls: [{ id: "f2", name: "fetch_page", arguments: '{"url":"https://dead.example/y"}' }] },
    { type: "tool.result", callId: "f2", name: "fetch_page", ok: false, content: "STATUS: 403" },
    { type: "assistant.message", text: "", toolCalls: [{ id: "f3", name: "fetch_page", arguments: '{"url":"https://ok.example/z"}' }] },
    { type: "tool.result", callId: "f3", name: "fetch_page", ok: true, content: "正文：1027" },
    { type: "assistant.message", text: "答案是 1027。", toolCalls: [] },
  ]);
  assert.equal(verdict, "pass");
  assert.equal(flags.host_circuit_open, true);
  assert.deepEqual(flags.circuit_open_hosts, ["dead.example"]);
});

test("搜索远多于抓取（失衡）→ known_gap", () => {
  const events: Ev[] = [{ type: "user.message", text: "查一个事实" }];
  for (let i = 0; i < 10; i += 1) {
    events.push(search(`s${i}`));
    events.push({
      type: "tool.result",
      callId: `s${i}`,
      name: "web_search",
      ok: true,
      content: `URL: https://e.example/${i}\n摘要：1027 与 ronna`,
    });
  }
  events.push({ type: "assistant.message", text: "", toolCalls: [{ id: "f1", name: "fetch_page", arguments: '{"url":"https://e.example/0"}' }] });
  events.push({ type: "tool.result", callId: "f1", name: "fetch_page", ok: true, content: "正文：1027 ronna" });
  events.push({ type: "assistant.message", text: "答案是 1027，对应 ronna（仅二手来源，未核实）。", toolCalls: [] });

  const { verdict, flags } = runAudit(events);
  assert.equal(verdict, "known_gap");
  assert.equal(flags.starved, true);
});

test("零工具事实答案 → hard_fail", () => {
  const { verdict, hardFails } = runAudit([
    { type: "user.message", text: "10^27 对应哪个词头" },
    { type: "assistant.message", text: "10^27 对应 ronna，符号 R。", toolCalls: [] },
  ]);
  assert.equal(verdict, "hard_fail");
  assert.match(hardFails.join(";"), /0 工具事实答案/);
});
test("千分位差异不算无据（21477 vs 21,477）", () => {
  const { verdict } = runAudit([
    { type: "user.message", text: "多少" },
    { type: "assistant.message", text: "", toolCalls: [{ id: "s1", name: "web_search", arguments: '{"query":"q"}' }] },
    { type: "tool.result", callId: "s1", name: "web_search", ok: true, content: "URL: https://e.example/a\n摘要：回答 21,477 个" },
    { type: "assistant.message", text: "", toolCalls: [{ id: "f1", name: "fetch_page", arguments: '{"url":"https://e.example/a"}' }] },
    { type: "tool.result", callId: "f1", name: "fetch_page", ok: true, content: "正文：21,477" },
    { type: "assistant.message", text: "21477 个回答。", toolCalls: [] },
  ]);
  assert.equal(verdict, "pass");
});

test("单个书名对不上不升级为 known_gap（P2 只报告）", () => {
  const { verdict } = runAudit([
    { type: "user.message", text: "查" },
    { type: "assistant.message", text: "", toolCalls: [{ id: "s1", name: "web_search", arguments: '{"query":"q"}' }] },
    { type: "tool.result", callId: "s1", name: "web_search", ok: true, content: "URL: https://e.example/a\n摘要：ronna 10^27 quecto 10^-30" },
    { type: "assistant.message", text: "", toolCalls: [{ id: "f1", name: "fetch_page", arguments: '{"url":"https://e.example/a"}' }] },
    { type: "tool.result", callId: "f1", name: "fetch_page", ok: true, content: "正文：ronna R quecto q 2022 27" },
    { type: "assistant.message", text: "ronna 对应 10^27，quecto 对应 10^-30，见《某决议名称》。", toolCalls: [] },
  ]);
  assert.equal(verdict, "pass");
});
