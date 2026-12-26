/**
 * crawl_site：BFS 队列 / robots / 去重 / 限速 / 落盘 / 断点续爬 / 增量。
 */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { crawlStatusTool, runCrawl } from "../src/core/tools/crawl-site";

async function withServer(handler: (url: string) => { status?: number; body: string }, fn: (base: string) => Promise<void>) {
  const requests: string[] = [];
  let current = handler;
  const server = createServer((req, res) => {
    const url = req.url ?? "/";
    requests.push(url);
    if (url === "/robots.txt") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("User-agent: *\nDisallow: /private\n");
      return;
    }
    const result = current(url);
    res.writeHead(result.status ?? 200, { "content-type": "text/html; charset=utf-8" });
    res.end(result.body);
  });
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const base = `http://127.0.0.1:${port}`;
  try {
    await fn(base);
  } finally {
    server.close();
  }
  return { requests, setHandler: (h: typeof handler) => { current = h; } };
}

const page = (links: string[]) =>
  `<html><head><title>t</title></head><body><p>正文 ${"x".repeat(100)}</p>${links
    .map((l) => `<a href="${l}">${l}</a>`)
    .join(" ")}</body></html>`;

test("crawl_site：BFS 抓同站页面、遵守 robots、结果落盘", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "crawl-test-"));
  const server = createServer((req, res) => {
    const url = req.url ?? "/";
    if (url === "/robots.txt") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("User-agent: *\nDisallow: /private\n");
      return;
    }
    const bodies: Record<string, string> = {
      "/a": page(["/b", "/private", "/c"]),
      "/b": page(["/a"]),
      "/c": page([]),
      "/private": page([]),
    };
    if (!(url in bodies)) {
      res.writeHead(404);
      res.end("no");
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(bodies[url]);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const base = `http://127.0.0.1:${port}`;
  try {
    const summary = await runCrawl(
      { seed: `${base}/a`, maxPages: 10, maxDepth: 2, rateLimitMs: 0, output: "out/pages.jsonl" },
      { workspace },
    );
    assert.equal(summary.fetched, 3, "应抓到 /a /b /c 三页");
    assert.ok(summary.skipped >= 1, "robots 禁止的 /private 应计入跳过");
    const lines = readFileSync(join(workspace, "out/pages.jsonl"), "utf8").trim().split("\n");
    assert.equal(lines.length, 3);
    const urls = lines.map((line) => JSON.parse(line).url);
    assert.ok(urls.some((u) => u.endsWith("/a")));
    assert.ok(!urls.some((u) => u.endsWith("/private")), "robots 禁止的页面不应写入结果");
    // 每页完整 Markdown 落盘
    const firstRecord = JSON.parse(lines[0]!);
    assert.match(firstRecord.markdownFile, /\.pages\//);
    assert.ok(existsSync(join(workspace, firstRecord.markdownFile)), "markdownFile 应真实存在");
    assert.ok(readFileSync(join(workspace, firstRecord.markdownFile), "utf8").length > 100);

    const status = await crawlStatusTool.run(
      { seed: `${base}/a`, output: "out/pages.jsonl" },
      { workspace, sessionId: "t" } as never,
    );
    assert.equal(status.ok, true, String(status.content));
    assert.match(status.content, /已抓取 3 页/);
    assert.match(status.content, /队列已清空/);
  } finally {
    server.close();
  }
});

test("crawl_site：断点续爬 + 增量（第二次只抓新增页）", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "crawl-test2-"));
  let bLinked = ["/a"];
  const bodies: Record<string, string> = {
    "/a": page(["/b"]),
    "/b": page([]),
    "/d": page([]),
  };
  const server = createServer((req, res) => {
    const url = req.url ?? "/";
    if (url === "/robots.txt") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("");
      return;
    }
    if (url === "/b") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(page(bLinked));
      return;
    }
    res.writeHead(url in bodies ? 200 : 404, { "content-type": "text/html; charset=utf-8" });
    res.end(bodies[url] ?? "no");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const base = `http://127.0.0.1:${port}`;
  const job = { seed: `${base}/a`, maxPages: 10, maxDepth: 2, rateLimitMs: 0, output: "out/p.jsonl" };
  try {
    const first = await runCrawl(job, { workspace });
    assert.equal(first.fetched, 2);
    const again = await runCrawl(job, { workspace });
    assert.equal(again.fetched, 0, "没变化时第二次不应重抓");

    // 站点新增了 /d，/b 的链接也变了 → refresh 重查已访问页，发现并抓 /d；结果按 URL 去重
    bLinked = ["/a", "/d"];
    const third = await runCrawl({ ...job, refresh: true }, { workspace });
    assert.equal(third.fetched, 3, "refresh 重查已访问页（/a /b）并抓到新增的 /d");
    const lines = readFileSync(join(workspace, "out/p.jsonl"), "utf8").trim().split("\n");
    assert.equal(lines.length, 3, "旧页不重复写入，只多出 /d 这一行");
    assert.ok(lines.some((line) => JSON.parse(line).url.endsWith("/d")));
  } finally {
    server.close();
  }
});

test("crawl_site：并发抓取 + 自定义字段抽取（fields schema）", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "crawl-test3-"));
  const bodies: Record<string, string> = {
    "/a": `<html><body><span class="date">2025-01-02</span>${page(["/b", "/c"])}</body></html>`,
    "/b": `<html><body><span class="date">2025-01-03</span>${page([])}</body></html>`,
    "/c": `<html><body><span class="date">2025-01-04</span>${page([])}</body></html>`,
  };
  const server = createServer((req, res) => {
    const url = req.url ?? "/";
    if (url === "/robots.txt") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("");
      return;
    }
    res.writeHead(url in bodies ? 200 : 404, { "content-type": "text/html; charset=utf-8" });
    res.end(bodies[url] ?? "no");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const base = `http://127.0.0.1:${port}`;
  try {
    const summary = await runCrawl(
      {
        seed: `${base}/a`,
        maxPages: 5,
        maxDepth: 2,
        rateLimitMs: 0,
        concurrency: 2,
        output: "out/fields.jsonl",
        fields: { date: { pattern: '<span class="date">([^<]+)</span>' } },
      },
      { workspace },
    );
    assert.equal(summary.fetched, 3);
    const records = readFileSync(join(workspace, "out/fields.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.equal(records.length, 3);
    const dates = records.map((record) => record.fields?.date).sort();
    assert.deepEqual(dates, ["2025-01-02", "2025-01-03", "2025-01-04"]);
  } finally {
    server.close();
  }
});
