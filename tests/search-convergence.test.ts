/**
 * 「只搜不抓」收敛机制（task 1/2/3）回归测试。
 *
 * 现场：Q5 那次 10 次 web_search、0 次 fetch_page，全程只读摘要就下结论。
 * 修复：连续搜索不抓页面时提示打开 1 个候选；收尾时 0 抓取则打回一次。
 * 所有规则都是通用的，不包含任何具体题目/人名词。
 */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { AgentLoop, mergeCandidates, pickBestCandidate, rankSearchCandidates } from "../src/core/agent-loop";
import { buildBenchPrompt } from "../src/core/bench/prompt";
import { ScriptedProvider, callTool, say } from "../src/core/llm/scripted";
import { Session } from "../src/core/session";
import { ToolRegistry } from "../src/core/tools/registry";
import type { Tool, ToolResult } from "../src/core/types";

interface Hit {
  title: string;
  url: string;
  snippet: string;
}

function searchContent(hits: Hit[]): string {
  return [
    "后端: tavily",
    ...hits.map((hit, i) => `[${i + 1}] ${hit.title}\nURL: ${hit.url}\n来源: tavily\n摘要: ${hit.snippet}`),
  ].join("\n\n");
}

const NEUTRAL_HITS: Hit[] = [
  { title: "词条页", url: "https://baike.baidu.com/item/1", snippet: "二手词条" },
  { title: "字典页", url: "https://www.zdic.net/zi/1", snippet: "字义" },
  { title: "问答页", url: "https://zhidao.baidu.com/q/1", snippet: "网友回答" },
  { title: "官方页面", url: "https://www.example.org/news/2026/report.html", snippet: "关于蓝色小调的研究报告" },
  { title: "首页", url: "https://www.example.org/", snippet: "站点首页" },
];

function makeLoop(
  workspaces: string,
  steps: ConstructorParameters<typeof ScriptedProvider>[0],
  options: { fetchOk?: boolean; searchHits?: Hit[]; rejectGiveUp?: boolean } = {},
): { loop: AgentLoop; session: Session } {
  const workspace = mkdtempSync(join(tmpdir(), "search-converge-"));
  const session = Session.open({ dir: join(workspace, ".harness", "sessions"), workspace });
  const hits = options.searchHits ?? NEUTRAL_HITS;

  const search: Tool = {
    schema: {
      name: "web_search",
      description: "测试用",
      parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"], additionalProperties: false },
    },
    run: async (): Promise<ToolResult> => ({ ok: true, content: searchContent(hits) }),
  };
  const fetch: Tool = {
    schema: {
      name: "fetch_page",
      description: "测试用",
      parameters: { type: "object", properties: { url: { type: "string" } }, required: ["url"], additionalProperties: false },
    },
    run: async (): Promise<ToolResult> =>
      options.fetchOk === false ? { ok: false, content: "工具执行失败：fetch failed" } : { ok: true, content: "STATUS: 200\n正文" },
  };

  const loop = new AgentLoop({
    provider: new ScriptedProvider(steps),
    registry: new ToolRegistry({ defaultTimeoutMs: 2_000 }).register(search).register(fetch),
    session,
    workspace,
    maxTurns: 12,
    ...(options.rejectGiveUp ? { rejectGiveUp: true } : {}),
  });
  return { loop, session };
}

function nudges(session: Session, marker: string): string[] {
  return session
    .filter("user.message")
    .map((event) => event.text)
    .filter((text) => text.includes(marker));
}

const HINT_MARK = "只挑 1 个高价值候选";
const CONVERGE_MARK = "停止更换关键词，直接用已有信息收尾";
const VERIFY_MARK = "要么打开 1 个候选页核验后重答";

test("候选排序：排除百科/字典/问答，正文页排在首页前", () => {
  const urls = rankSearchCandidates(searchContent(NEUTRAL_HITS), "蓝色小调 的研究").map((c) => c.url);
  assert.equal(urls[0], "https://www.example.org/news/2026/report.html", "正文页应排第一");
  assert.ok(!urls.some((url) => url.includes("baike")), "百科要排除");
  assert.ok(!urls.some((url) => url.includes("zdic")), "字典要排除");
  assert.ok(!urls.some((url) => url.includes("zhidao")), "问答要排除");
  if (urls.includes("https://www.example.org/")) {
    assert.equal(urls[urls.length - 1], "https://www.example.org/", "根路径只能排在最后");
  }
});

test("候选排序：含题面关键词的页面获得更高优先级", () => {
  const hits: Hit[] = [
    { title: "普通新闻", url: "https://a.example.org/news/1.html", snippet: "无关内容" },
    { title: "相关新闻", url: "https://b.example.org/news/2.html", snippet: "讨论了蓝色小调这一说法" },
  ];
  const urls = rankSearchCandidates(searchContent(hits), "蓝色小调 的出处").map((c) => c.url);
  assert.equal(urls[0], "https://b.example.org/news/2.html");
});

test("候选池封顶生效", () => {
  const found = Array.from({ length: 8 }, (_, i) => ({ url: `https://x.example.org/a/${i}.html`, score: i, firstSeen: i }));
  const existing = Array.from({ length: 6 }, (_, i) => ({ url: `https://y.example.org/b/${i}.html`, score: i, firstSeen: i }));
  const merged = mergeCandidates(existing, found);
  assert.equal(merged.length, 10, "去重后最多保留 10 个");
});

test("连续 3 次只搜不抓：注入一次候选抓取提示", async () => {
  const { loop, session } = makeLoop("", [
    callTool("s1", "web_search", { query: "a" }),
    callTool("s2", "web_search", { query: "b" }),
    callTool("s3", "web_search", { query: "c" }),
    say("答案：蓝色小调"),
    say("答案：蓝色小调（仅二手摘要，未核实）"),
  ]);
  await loop.run("蓝色小调 是什么");

  const hints = nudges(session, HINT_MARK);
  assert.equal(hints.length, 1, "只提示一次");
  assert.match(hints[0]!, /www\.example\.org\/news/, "提示里要带候选 URL");
  assert.match(hints[0]!, /不要再新增搜索词/);
});

test("抓取尝试失败后不再催抓（失败也算抓过）", async () => {
  const { loop, session } = makeLoop(
    "",
    [
      callTool("s1", "web_search", { query: "a" }),
      callTool("s2", "web_search", { query: "b" }),
      callTool("f1", "fetch_page", { url: "https://www.example.org/news/2026/report.html" }),
      callTool("s3", "web_search", { query: "c" }),
      callTool("s4", "web_search", { query: "d" }),
      say("答案：蓝色小调"),
    ],
    { fetchOk: false },
  );
  await loop.run("蓝色小调 是什么");

  assert.equal(nudges(session, HINT_MARK).length, 0, "抓取失败后不该再催抓");
  assert.equal(nudges(session, CONVERGE_MARK).length, 0, "也不该触发收敛提示");
  assert.equal(nudges(session, VERIFY_MARK).length, 0, "收尾也不该打回");
});

test("连续 5 次搜索无抓取：出现收敛提示", async () => {
  const steps = Array.from({ length: 5 }, (_, i) => callTool(`s${i}`, "web_search", { query: `q${i}` }));
  steps.push(say("答案：蓝色小调"), say("答案：蓝色小调（仅二手摘要，未核实）"));
  const { loop, session } = makeLoop("", steps);
  await loop.run("蓝色小调 是什么");

  assert.equal(nudges(session, HINT_MARK).length, 1, "先提示抓候选");
  assert.equal(nudges(session, CONVERGE_MARK).length, 1, "达到 5 次要提示收敛");
});

test("收尾时 0 抓取且存在候选：打回一次，第二次不再打回", async () => {
  const { loop, session } = makeLoop("", [
    callTool("s1", "web_search", { query: "a" }),
    say("答案：蓝色小调"),
    say("答案：蓝色小调（仅二手摘要，未核实）"),
  ]);
  await loop.run("蓝色小调 是什么");

  const checks = nudges(session, VERIFY_MARK);
  assert.equal(checks.length, 1, "最多打回一次");
  assert.match(checks[0]!, /仅二手摘要，未核实/);
});

test("没有候选 URL 时收尾不打回", async () => {
  const { loop, session } = makeLoop("", [callTool("s1", "web_search", { query: "a" }), say("答案：蓝色小调")], {
    searchHits: [],
  });
  await loop.run("蓝色小调 是什么");
  assert.equal(nudges(session, VERIFY_MARK).length, 0, "无候选不该发空指令");
});

test("rejectGiveUp 与收尾核验在同一轮互斥（全局打回上限=1 时后续核验不再触发）", async () => {
  const { loop, session } = makeLoop(
    "",
    [
      callTool("s1", "web_search", { query: "a" }),
      say("没找到"),
      say("答案：蓝色小调"),
      say("答案：蓝色小调（仅二手摘要，未核实）"),
    ],
    { rejectGiveUp: true },
  );
  await loop.run("蓝色小调 是什么");

  const giveUp = nudges(session, "这个答复等于放弃");
  const verify = nudges(session, VERIFY_MARK);
  assert.equal(giveUp.length, 1, "放弃性答复只该触发放弃打回");
  assert.equal(verify.length, 0, "全局打回上限=1 后，后续的核验打回被上限挡住（不再触发）");

  // 顺序断言：放弃打回必须紧跟在「没找到」之后，而不是同轮再叠一条核验
  const texts = session.filter("user.message").map((event) => event.text);
  const giveUpIndex = texts.findIndex((text) => text.includes("这个答复等于放弃"));
  assert.ok(giveUpIndex > 0);
  assert.ok(!texts[giveUpIndex - 1]!.includes(VERIFY_MARK), "同轮不能叠加两种打回");
});

test("提示词与注入文本都不含任何具体题目词", () => {
  const prompt = buildBenchPrompt({ workspace: "/w", tools: [], maxTurns: 12, model: "m", searchBudget: 16 });
  for (const banned of ["邵艾伦", "孙浩然", "喝大水", "练薄肌", "睡大觉", "UIUC", "伊利诺伊"]) {
    assert.equal(prompt.includes(banned), false, `提示词不应出现「${banned}」`);
  }
  assert.match(prompt, /摘要已直接写出具体答案时，可以直接作答/, "应有通用规则");
  assert.match(prompt, /仅二手摘要，未核实/, "应给出标注口径");
});
test("抓取失败后继续搜索 5 次：触发收敛且只一次", async () => {
  const steps = [
    callTool("f1", "fetch_page", { url: "https://www.example.org/news/2026/report.html" }),
    ...Array.from({ length: 5 }, (_, i) => callTool(`s${i}`, "web_search", { query: `q${i}` })),
    say("答案：蓝色小调"),
    say("答案：蓝色小调（仅二手摘要，未核实）"),
  ];
  const { loop, session } = makeLoop("", steps, { fetchOk: false });
  await loop.run("蓝色小调 是什么");

  assert.equal(nudges(session, CONVERGE_MARK).length, 1, "失败后仍要继续收敛，且只发一次");
  assert.equal(nudges(session, HINT_MARK).length, 0, "已经尝试过抓取，不再催抓候选");
});

test("抓取成功后不触发收敛提示", async () => {
  const steps = [
    callTool("f1", "fetch_page", { url: "https://www.example.org/news/2026/report.html" }),
    ...Array.from({ length: 6 }, (_, i) => callTool(`s${i}`, "web_search", { query: `q${i}` })),
    say("答案：蓝色小调"),
  ];
  const { loop, session } = makeLoop("", steps, { fetchOk: true });
  await loop.run("蓝色小调 是什么");

  assert.equal(nudges(session, CONVERGE_MARK).length, 0, "成功抓过就不再收敛");
});

test("抓取尝试会清零计数：失败后 4 次搜索不触发收敛", async () => {
  const steps = [
    ...Array.from({ length: 4 }, (_, i) => callTool(`a${i}`, "web_search", { query: `a${i}` })),
    callTool("f1", "fetch_page", { url: "https://www.example.org/news/2026/report.html" }),
    ...Array.from({ length: 4 }, (_, i) => callTool(`b${i}`, "web_search", { query: `b${i}` })),
    say("答案：蓝色小调"),
    say("答案：蓝色小调（仅二手摘要，未核实）"),
  ];
  const { loop, session } = makeLoop("", steps, { fetchOk: false });
  await loop.run("蓝色小调 是什么");

  assert.equal(nudges(session, CONVERGE_MARK).length, 0, "抓取尝试后计数清零，4 次搜索不该收敛");
});

test("先入池的媒体候选不会压住后续更高分的官方候选", () => {
  // 第一轮：只有媒体页（先入池，分数低）
  const media = [
    { url: "https://news.example.com/article/1", score: 5, firstSeen: 0 },
    { url: "https://other.example.com/x", score: 0, firstSeen: 1 },
  ];
  // 第二轮：出现官方候选（分数更高，但后到）
  const official = [{ url: "https://x.com/someone/status/9", score: 10, firstSeen: 2 }];

  const pool = mergeCandidates(media, official);
  assert.equal(pool[0]!.url, "https://x.com/someone/status/9", "官方候选应排到池首");
  assert.equal(pool[0]!.score, 10);
  assert.equal(pickBestCandidate(pool), "https://x.com/someone/status/9", "C2 必须取最高分候选");
});

test("同一 URL 多次出现保留最高分，同分按首次出现", () => {
  const first = [{ url: "https://a.example/x", score: 2, firstSeen: 5 }];
  const second = [
    { url: "https://a.example/x", score: 8, firstSeen: 9 },
    { url: "https://b.example/y", score: 8, firstSeen: 1 },
  ];
  const pool = mergeCandidates(first, second);
  assert.equal(pool.length, 2, "同 URL 去重");
  const a = pool.find((c) => c.url === "https://a.example/x")!;
  assert.equal(a.score, 8, "保留最高分");
  assert.equal(a.firstSeen, 5, "保留最早出现位置");
  assert.equal(pool[0]!.url, "https://b.example/y", "同分时首次出现更早的排前");
});

test("候选池按分数封顶，取前 N 条", () => {
  const found = Array.from({ length: 15 }, (_, i) => ({ url: `https://c.example/${i}`, score: i, firstSeen: i }));
  const pool = mergeCandidates([], found, 5);
  assert.equal(pool.length, 5);
  assert.deepEqual(pool.map((c) => c.score), [14, 13, 12, 11, 10], "保留分数最高的 5 条");
});