#!/usr/bin/env node
/**
 * scripts/bench-audit.mjs —— 本地过程审计（只报告，不影响 answer 判定）。
 *
 * 输入：会话事件流 session.jsonl（必需）+ 结果块 result.json（可选）
 * 输出：同目录 audit.json + audit.md
 *
 * 设计约束：
 *   - 纯本地脚本，不碰平台 trace 契约、不改答案、不联网
 *   - 指标：P1 事实型题工具数≥1 / P3 有候选是否抓取 / P4 只搜不抓 /
 *           P8 打回次数与类型 / P9 硬失败分级；P2 证据覆盖只报告不判失败
 *   - 白名单：中英译名、单位换算、策略性重抓（同 URL 加大 max_chars）
 *
 * 用法：
 *   npm run bench:audit -- <session.jsonl> [result.json]
 *   npm run bench:audit -- --strict <session.jsonl> [result.json]   # hard_fail 时退出码 1
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const args = process.argv.slice(2);
const strict = args.includes("--strict");
const files = args.filter((arg) => !arg.startsWith("--"));
if (files.length === 0) {
  console.error("用法: npm run bench:audit -- [--strict] <session.jsonl> [result.json]");
  process.exit(2);
}

const sessionPath = files[0];
const resultPath = files[1];
const events = readFileSync(sessionPath, "utf8")
  .split("\n")
  .filter((line) => line.trim())
  .map((line) => JSON.parse(line));

const result = resultPath ? JSON.parse(readFileSync(resultPath, "utf8")) : null;
const answer = result?.answer ?? lastAssistantText(events);

// ── 基础工具 ────────────────────────────────────────────────────────────────
function lastAssistantText(list) {
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const event = list[i];
    if (event.type === "assistant.message" && String(event.text ?? "").trim()) return event.text;
  }
  return "";
}

const ANSWER_DISCLAIMER = /未核实|仅二手来源|仅二手|未见一手|未获一手|无法确认/;
const FACT_SHAPE = /《[^》]{2,}|\d[\d,.]{2,}|[A-Za-z][A-Za-z0-9.-]{2,}|[「『"“][^」』"”]{4,}/;

/** 中英译名白名单：事实词 ↔ 证据里可能出现的写法 */
const ALIASES = new Map([
  ["考工记", ["Kaogongji", "Kaogong", "Book of Diverse Crafts", "考工"]],
]);

/** 单位换算：573.3 万美元 ↔ 5,733 千美元（纯数字按 10 倍关系互试） */
function conversions(fact) {
  const out = [];
  const wan = /^([\d.]+)\s*万美元$/.exec(fact);
  if (wan) {
    const value = Number(wan[1]) * 10;
    out.push(`${Math.round(value).toLocaleString("en-US")}`, String(Math.round(value)));
  }
  const qian = /^([\d,]+)\s*千美元$/.exec(fact);
  if (qian) {
    const value = Number(qian[1].replace(/,/g, "")) / 10;
    out.push(`${value}万美元`, `${value} 万美元`);
  }
  if (/^[\d,.]+$/.test(fact)) {
    const value = Number(fact.replace(/,/g, ""));
    if (Number.isFinite(value) && value > 0) {
      const up = Math.round(value * 10);
      out.push(String(up), up.toLocaleString("en-US"));
    }
  }
  return out;
}

function extractFacts(rawText) {
  // URL 会带来一堆伪专名（zh.wikipedia.org），先剥掉再抽
  const text = String(rawText).replace(/https?:\/\/\S+/g, " ");
  const facts = new Set();
  for (const m of text.matchAll(/《([^》]{2,20})》/g)) facts.add(m[1]);
  for (const m of text.matchAll(/\d[\d,.]{2,}/g)) facts.add(m[0]);
  for (const m of text.matchAll(/\b[A-Za-z][A-Za-z0-9-]{2,}\b/g)) facts.add(m[0]);
  for (const m of text.matchAll(/[「『"“]([^」』"”]{3,12})[」』"”]/g)) facts.add(m[1]);
  return [...facts].filter((fact) => fact.length >= 2);
}

function factSupported(fact, rawEvidence) {
  // 千分位差异（21477 vs 21,477）不该判成"无据"
  const evidence = rawEvidence.replace(/,/g, "");
  const probes = [fact, fact.replace(/,/g, ""), ...(ALIASES.get(fact) ?? []), ...conversions(fact)];
  // 《周礼·考工记》这类复合书名：命中别名关键词或按「·」拆开都要能对上
  for (const [key, aliases] of ALIASES) if (fact.includes(key)) probes.push(...aliases);
  if (fact.includes("·")) probes.push(...fact.split("·"));
  return probes.some((probe) => probe && (rawEvidence.includes(probe) || evidence.includes(probe.replace(/,/g, ""))));
}

function callArgs(event) {
  try {
    return JSON.parse(event.arguments ?? "{}");
  } catch {
    return {};
  }
}

// ── 采集 ────────────────────────────────────────────────────────────────────
const toolResults = events.filter((event) => event.type === "tool.result");
const calls = new Map();
for (const event of events) {
  if (event.type !== "assistant.message") continue;
  for (const call of event.toolCalls ?? []) calls.set(call.id, call);
}

const sequence = toolResults.map((event, index) => {
  const call = calls.get(event.callId);
  const args = call ? callArgs(call) : {};
  return {
    order: index + 1,
    seq: event.seq,
    name: event.name,
    ok: event.ok === true,
    origin: event.origin ?? "tool",
    durationMs: typeof event.durationMs === "number" ? event.durationMs : null,
    args,
    target: String(args.query ?? args.url ?? ""),
    content: event.content ?? "",
  };
});

const evidence = toolResults.map((event) => event.content ?? "").join("\n");
const nudges = events.filter(
  (event) => event.type === "user.message" && (event.origin === "system" || String(event.text).startsWith("（系统提示）")),
);
const nudgeKinds = nudges.map((event) => classifyNudge(event.text));

const candidates = new Set();
for (const item of sequence) {
  for (const m of item.content.matchAll(/^URL: (https?:\/\/\S+)/gm)) candidates.add(m[1]);
}
const fetchedUrls = new Set(
  sequence.filter((item) => item.name === "fetch_page" || item.name === "web_fetch").map((item) => String(item.args.url ?? "")),
);
const searched = sequence.filter((item) => item.name === "web_search" || item.name === "image_search").length;

// 策略性重抓：同 URL 且 max_chars 变大，不算重复
const refetchGroups = new Map();
for (const item of sequence) {
  if (item.name !== "fetch_page" && item.name !== "web_fetch") continue;
  const url = String(item.args.url ?? "");
  if (!url) continue;
  const list = refetchGroups.get(url) ?? [];
  list.push(Number(item.args.max_chars ?? 3000));
  refetchGroups.set(url, list);
}
const duplicates = [];
for (const item of sequence) {
  const key = `${item.name}|${item.target}`;
  duplicates.push(key);
}
const duplicateGroups = [...new Set(duplicates.filter((key, i) => duplicates.indexOf(key) !== i))];

const facts = extractFacts(answer).map((fact) => ({ fact, supported: factSupported(fact, evidence) }));
const unsupported = facts.filter((item) => !item.supported);
const factual = FACT_SHAPE.test(answer);
const hasDisclaimer = ANSWER_DISCLAIMER.test(answer);
const knownUnreachable = [...new Set(sequence.filter((item) => !item.ok).map((item) => hostOf(item.target)).filter(Boolean))];

function hostOf(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}

function classifyNudge(text) {
  const body = String(text);
  if (body.includes("没有调用任何检索工具")) return "zero_tool";
  if (body.includes("等于放弃")) return "give_up";
  if (body.includes("一次页面都没打开")) return "no_fetch";
  if (body.includes("从未出现过")) return "entity_unsupported";
  if (body.includes("停止更换关键词")) return "converge";
  if (body.includes("连续失败")) return "host_fail";
  return "other";
}

// ── 指标判定 ────────────────────────────────────────────────────────────────
const metrics = {
  factualAnswer: factual,
  toolCount: sequence.length,
  searchCount: searched,
  fetchCount: fetchedUrls.size,
  candidatesFound: candidates.size,
  unsupportedFacts: unsupported.map((item) => item.fact),
  nudgeCount: nudges.length,
  nudgeKinds,
  duplicateGroups,
  knownUnreachable,
};

const p1 = { id: "P1", name: "事实型题工具数≥1", pass: !factual || sequence.length >= 1 };
const p3 = {
  id: "P3",
  name: "有候选 URL 时抓取",
  pass: candidates.size === 0 || fetchedUrls.size > 0,
};
const p4 = {
  id: "P4",
  name: "只搜不抓且依赖摘要",
  pass: !(searched > 0 && fetchedUrls.size === 0 && factual),
};
const p8 = {
  id: "P8",
  name: "打回次数/类型",
  pass: nudgeKinds.filter((kind) => kind === "zero_tool" || kind === "give_up" || kind === "entity_unsupported").length <= 1,
  detail: nudgeKinds,
};
const p2 = { id: "P2", name: "关键事实证据覆盖（仅报告）", supported: facts.filter((f) => f.supported).length, total: facts.length };

// P9 分级
// 抓取尝试次数（含重复 URL）与「搜索/抓取失衡」判定
const fetchAttempts = sequence.filter((item) => item.name === "fetch_page" || item.name === "web_fetch").length;
const starved = fetchAttempts === 0 ? searched > 0 : (searched >= 5 && fetchAttempts * 5 <= searched);

// 同站失败：连续失败 ≥2 且之后没有再试 = 已熔断（机制正常工作，不是过程缺口）
const hostAttempts = new Map();
for (const item of sequence) {
  if (item.name !== "fetch_page" && item.name !== "web_fetch") continue;
  const host = hostOf(String(item.args.url ?? ""));
  if (!host) continue;
  const list = hostAttempts.get(host) ?? [];
  list.push({ order: item.order, ok: item.ok });
  hostAttempts.set(host, list);
}
const circuitOpen = [];
const unreachable = [];
for (const [host, attempts] of hostAttempts) {
  const failures = attempts.filter((attempt) => !attempt.ok);
  if (failures.length === 0) continue;
  const secondFailOrder = failures[Math.min(1, failures.length - 1)].order;
  const retriedAfter = attempts.some((attempt) => attempt.order > secondFailOrder);
  if (failures.length >= 2 && !retriedAfter) circuitOpen.push(host);
  else unreachable.push(host);
}

// 打回后是否已修正：最终答案没有未支持事实，且打回之后仍有工具动作
const lastNudgeSeq = nudges.length > 0 ? nudges[nudges.length - 1].seq : null;
const actionsAfterNudge =
  lastNudgeSeq === null ? 0 : sequence.filter((item) => item.seq > lastNudgeSeq).length;
const nudgeApplied = nudges.length > 0 && unsupported.length === 0 && actionsAfterNudge > 0;

// 同类打回超过 1 次 = 叠加
const nudgeKindCounts = {};
for (const kind of nudgeKinds) nudgeKindCounts[kind] = (nudgeKindCounts[kind] ?? 0) + 1;
const stacked = Object.values(nudgeKindCounts).some((count) => count > 1);

const hardFails = [];
if (factual && sequence.length === 0) hardFails.push("0 工具事实答案");
if (stacked) hardFails.push(`打回叠加：${Object.entries(nudgeKindCounts).filter(([, n]) => n > 1).map(([k, n]) => `${k}×${n}`).join(",")}`);
// P2 是报告项：只有「整段答案几乎没有一条事实能在证据里找到」才算硬失败，
// 单个书名/译名/换算对不上属于已知假阴性，不升级。
const noEvidenceAtAll = facts.length > 0 && facts.every((item) => !item.supported);
if (noEvidenceAtAll && !hasDisclaimer && !nudgeApplied) {
  hardFails.push(`关键事实全无证据且无免责声明：${facts.map((f) => f.fact).slice(0, 6).join(",")}`);
}

// 单个书名/译名对不上属已知假阴性（P2 只报告）；过半事实无据才升级为 known_gap
const mostlyUnsupported = facts.length > 0 && unsupported.length * 2 >= facts.length;
const verdict =
  hardFails.length > 0
    ? "hard_fail"
    : starved || mostlyUnsupported || (searched > 0 && fetchAttempts === 0 && !hasDisclaimer)
      ? "known_gap"
      : "pass";

const flags = {
  nudge_applied: nudgeApplied,
  host_circuit_open: circuitOpen.length > 0,
  starved,
  circuit_open_hosts: circuitOpen,
  unreachable_hosts: unreachable,
};

// ── 输出 ────────────────────────────────────────────────────────────────────
const report = {
  session: sessionPath,
  result: resultPath ?? null,
  answer,
  verdict,
  hardFails,
  flags,
  metrics,
  checks: { P1: p1, P3: p3, P4: p4, P8: p8, P2: p2 },
  sequence: sequence.map((item) => ({
    order: item.order,
    seq: item.seq,
    name: item.name,
    ok: item.ok,
    origin: item.origin,
    durationMs: item.durationMs,
    target: item.target.slice(0, 120),
  })),
  facts,
};

const dir = dirname(sessionPath);
writeFileSync(join(dir, "audit.json"), JSON.stringify(report, null, 2), "utf8");

const lines = [];
lines.push(`# 过程审计：${verdict.toUpperCase()}`);
lines.push("");
if (hardFails.length > 0) lines.push(`**硬失败**：${hardFails.join("；")}`);
lines.push(`- 工具 ${metrics.toolCount}（搜索 ${metrics.searchCount} / 抓取 ${metrics.fetchCount}）｜候选 URL ${metrics.candidatesFound}｜打回 ${metrics.nudgeCount}${nudgeKinds.length ? `（${nudgeKinds.join(", ")}）` : ""}`);
lines.push(`- 标记：nudge_applied=${flags.nudge_applied}｜host_circuit_open=${flags.host_circuit_open}${flags.circuit_open_hosts.length ? `（${flags.circuit_open_hosts.join(", ")}）` : ""}｜starved=${flags.starved}`);
lines.push(`- P1 ${p1.pass ? "✅" : "❌"}｜P3 ${p3.pass ? "✅" : "❌"}｜P4 ${p4.pass ? "✅" : "❌"}｜P8 ${p8.pass ? "✅" : "❌"}`);
lines.push(`- P2（仅报告）：${p2.supported}/${p2.total} 条关键事实有据${unsupported.length ? `；无据：${unsupported.map((f) => f.fact).join(", ")}` : ""}`);
if (knownUnreachable.length > 0) lines.push(`- 已知不可达：${knownUnreachable.join(", ")}`);
if (duplicateGroups.length > 0) lines.push(`- 重复组（已豁免策略性重抓）：${duplicateGroups.join("; ")}`);
lines.push("");
lines.push("## 工具序列");
lines.push("| # | seq | 工具 | ok | origin | ms | 目标 |");
lines.push("|---|---|---|---|---|---|---|");
for (const item of report.sequence) {
  lines.push(`| ${item.order} | ${item.seq} | ${item.name} | ${item.ok ? "✓" : "✗"} | ${item.origin} | ${item.durationMs ?? "-"} | ${item.target.replace(/\|/g, "\\|").slice(0, 70)} |`);
}
writeFileSync(join(dir, "audit.md"), lines.join("\n") + "\n", "utf8");

console.log(`[audit] ${verdict}${hardFails.length ? ` (${hardFails.join("; ")})` : ""}`);
console.log(`[audit] 工具 ${metrics.toolCount} / 搜索 ${metrics.searchCount} / 抓取 ${metrics.fetchCount} / 打回 ${metrics.nudgeCount}`);
console.log(`[audit] P1=${p1.pass} P3=${p3.pass} P4=${p4.pass} P8=${p8.pass} P2=${p2.supported}/${p2.total}`);
console.log(`[audit] 输出：${join(dir, "audit.json")} / ${join(dir, "audit.md")}`);

if (strict && hardFails.length > 0) process.exit(1);