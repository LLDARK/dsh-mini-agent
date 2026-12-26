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
    assert.equal(third.changed, 1, "/b 的正文（链接）变了，应记一次变更");
    const lines = readFileSync(join(workspace, "out/p.jsonl"), "utf8").trim().split("\n");
    assert.equal(lines.length, 4, "未变的 /a 不重复写；/b 变更追加新行 + /d 新行 = 4");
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

test("crawl_site：5xx 重试后成功（max_retries / retry_base_ms）", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "crawl-retry-"));
  let hits = 0;
  const server = createServer((req, res) => {
    if (req.url === "/robots.txt") { res.writeHead(404); res.end("no"); return; }
    hits += 1;
    if (hits === 1) { res.writeHead(500); res.end("boom"); return; }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(page([]));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  try {
    const summary = await runCrawl(
      { seed: `http://127.0.0.1:${port}/a`, maxPages: 1, rateLimitMs: 0, maxRetries: 1, retryBaseMs: 5, output: "r.jsonl" },
      { workspace },
    );
    assert.equal(summary.fetched, 1, "重试后应成功");
    assert.equal(summary.failed, 0);
    assert.equal(hits, 2, "应重试一次");
  } finally {
    server.close();
  }
});

test("crawl_site：include / exclude URL 过滤", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "crawl-filter-"));
  const bodies: Record<string, string> = { "/a": page(["/b", "/c", "/d"]), "/b": page([]), "/c": page([]), "/d": page([]) };
  const server = createServer((req, res) => {
    const u = req.url ?? "/";
    if (u === "/robots.txt") { res.writeHead(404); res.end("no"); return; }
    res.writeHead(u in bodies ? 200 : 404, { "content-type": "text/html; charset=utf-8" });
    res.end(bodies[u] ?? "no");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  try {
    const summary = await runCrawl(
      { seed: `http://127.0.0.1:${port}/a`, include: ["/(b|c)$"], exclude: ["/c$"], maxPages: 10, rateLimitMs: 0, output: "f.jsonl" },
      { workspace },
    );
    const lines = readFileSync(join(workspace, "f.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l).url as string);
    assert.ok(lines.some((u) => u.endsWith("/b")), "include 的 /b 应被抓");
    assert.ok(!lines.some((u) => u.endsWith("/c")), "exclude 的 /c 不应被抓");
    assert.ok(!lines.some((u) => u.endsWith("/d")), "不匹配 include 的 /d 不应被抓");
    assert.equal(summary.fetched, 2);
  } finally {
    server.close();
  }
});

test("crawl_site：sitemap 发现（sitemap index + urlset）", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "crawl-sitemap-"));
  let base = "";
  const server = createServer((req, res) => {
    const u = req.url ?? "/";
    if (u === "/robots.txt") { res.writeHead(200, { "content-type": "text/plain" }); res.end(`User-agent: *\nSitemap: ${base}/sitemap-index.xml\n`); return; }
    if (u === "/sitemap-index.xml") { res.writeHead(200, { "content-type": "application/xml" }); res.end(`<sitemapindex><sitemap><loc>${base}/sitemap1.xml</loc></sitemap></sitemapindex>`); return; }
    if (u === "/sitemap1.xml") { res.writeHead(200, { "content-type": "application/xml" }); res.end(`<urlset><url><loc>${base}/s1</loc></url><url><loc>${base}/s2</loc></url></urlset>`); return; }
    if (u === "/a" || u === "/s1" || u === "/s2") { res.writeHead(200, { "content-type": "text/html; charset=utf-8" }); res.end(page([]).replace("</body>", `<p>${u}</p></body>`)); return; }
    res.writeHead(404); res.end("no");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  base = `http://127.0.0.1:${port}`;
  try {
    const summary = await runCrawl(
      { seed: `${base}/a`, sitemap: true, maxPages: 5, maxDepth: 1, rateLimitMs: 0, output: "s.jsonl" },
      { workspace },
    );
    const urls = readFileSync(join(workspace, "s.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l).url as string);
    assert.ok(urls.some((u) => u.endsWith("/s1")));
    assert.ok(urls.some((u) => u.endsWith("/s2")));
    assert.equal(summary.fetched, 3);
  } finally {
    server.close();
  }
});

test("crawl_site：ETag 条件请求 → 304 未变更不再重复写", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "crawl-etag-"));
  const server = createServer((req, res) => {
    if (req.url === "/robots.txt") { res.writeHead(404); res.end("no"); return; }
    if (req.headers["if-none-match"] === '"v1"') { res.writeHead(304); res.end(); return; }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", etag: '"v1"' });
    res.end(page([]));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  try {
    const job = { seed: `http://127.0.0.1:${port}/a`, maxPages: 2, rateLimitMs: 0, output: "e.jsonl" };
    const first = await runCrawl(job, { workspace });
    assert.equal(first.fetched, 1);
    const second = await runCrawl({ ...job, refresh: true }, { workspace });
    assert.equal(second.notModified, 1, "应收到 304");
    assert.equal(second.fetched, 0);
  } finally {
    server.close();
  }
});

test("crawl_site：CSS 选择器字段 + JSON-LD + cookie jar", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "crawl-css-"));
  let cookieSeen = "";
  const aHtml = `<html><body><h1>标题 X</h1><a class="dl" href="https://x.example/file.pdf">PDF</a>
    <script type="application/ld+json">{"@type":"Article","name":"JSONLD_OK"}</script>
    <a href="/b">b</a></body></html>`;
  const server = createServer((req, res) => {
    const u = req.url ?? "/";
    if (u === "/robots.txt") { res.writeHead(404); res.end("no"); return; }
    if (u === "/a") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "set-cookie": "sid=abc123; Path=/" });
      res.end(aHtml);
      return;
    }
    if (u === "/b") {
      cookieSeen = String(req.headers.cookie ?? "");
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(page([]));
      return;
    }
    res.writeHead(404);
    res.end("no");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}`;
  try {
    await runCrawl(
      {
        seed: `${base}/a`,
        maxPages: 5,
        rateLimitMs: 0,
        cookies: true,
        jsonld: true,
        fields: { title: { selector: "h1" }, pdf: { selector: "a.dl", attr: "href" } },
        output: "x.jsonl",
      },
      { workspace },
    );
    const records = readFileSync(join(workspace, "x.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.equal(records[0].fields.title, "标题 X");
    assert.equal(records[0].fields.pdf, "https://x.example/file.pdf");
    assert.equal(records[0].jsonLd[0].name, "JSONLD_OK");
    assert.match(cookieSeen, /sid=abc123/, "cookie 应随第二次请求发送");
  } finally {
    server.close();
  }
});

test("crawl_site：refresh 时内容变化 → 写新记录（changed + 新 markdown）", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "crawl-changed-"));
  let version = 1;
  const server = createServer((req, res) => {
    if (req.url === "/robots.txt") { res.writeHead(404); res.end("no"); return; }
    if (req.headers["if-none-match"] === `"v${version}"`) { res.writeHead(304); res.end(); return; }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", etag: `"v${version}"` });
    res.end(`<html><body><h1>第${version}版</h1><p>正文 CHANGED_V${version} ${"x".repeat(50)}</p></body></html>`);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  const job = { seed: `http://127.0.0.1:${port}/a`, maxPages: 2, rateLimitMs: 0, output: "c.jsonl" };
  try {
    const first = await runCrawl(job, { workspace });
    assert.equal(first.fetched, 1);
    assert.equal(first.changed, 0);

    version = 2;
    const second = await runCrawl({ ...job, refresh: true }, { workspace });
    assert.equal(second.changed, 1, "内容变化应计入 changed");
    assert.equal(second.notModified, 0);
    const records = readFileSync(join(workspace, "c.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.equal(records.length, 2, "变更后追加一条新记录");
    assert.equal(records[1].changed, true);
    assert.match(readFileSync(join(workspace, records[1].markdownFile), "utf8"), /CHANGED_V2/);
  } finally {
    server.close();
  }
});
