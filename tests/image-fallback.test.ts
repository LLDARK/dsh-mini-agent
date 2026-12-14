/**
 * 图片剥离降级的回归测试。
 *
 * 缺陷：服务端不支持多模态时 client 会剥掉图片重试，但不告诉模型「图片没了」，
 * 图片线索题于是变成无图纯文本，模型容易瞎猜实体。
 */
import assert from "node:assert/strict";
import test from "node:test";

import { DeepSeekProvider, IMAGE_UNAVAILABLE_NOTICE } from "../src/core/llm/client";
import type { LlmRequest } from "../src/core/types";

interface WireMessage {
  role: string;
  content: unknown;
}

interface WireBody {
  messages: WireMessage[];
}

function makeProvider(): DeepSeekProvider {
  return new DeepSeekProvider({
    apiKey: "test-key",
    baseUrl: "http://mock.local/v1",
    models: ["mock-model"],
    maxRetries: 0,
  });
}

function hasImagePart(body: WireBody): boolean {
  return body.messages.some(
    (message) =>
      Array.isArray(message.content) &&
      message.content.some((part) => (part as { type?: string }).type === "image_url"),
  );
}

const withImage: LlmRequest = {
  messages: [
    { role: "system", content: "你是助手" },
    { role: "user", content: "看图回答问题", imageUrls: ["data:image/png;base64,AAAA"] },
  ],
  tools: [],
};

test("服务端拒绝图片时：第二次请求去掉图片并带上「图片未载入」提示", async () => {
  const original = globalThis.fetch;
  const bodies: WireBody[] = [];
  globalThis.fetch = (async (_url: string, init?: { body?: string }) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as WireBody;
    bodies.push(body);
    if (hasImagePart(body)) {
      return new Response(JSON.stringify({ error: { message: "image_url is not supported" } }), {
        status: 400,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(
      JSON.stringify({ choices: [{ message: { content: "缺图，无法确认图中的实体" } }], usage: {} }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;

  try {
    const reply = await makeProvider().chat(withImage);

    assert.equal(bodies.length, 2, "应当重试一次");
    assert.equal(hasImagePart(bodies[1]!), false, "重试请求里不能还有图片");
    const system = bodies[1]!.messages.find((message) => message.role === "system");
    assert.ok(system, "应保留 system 消息");
    assert.match(String(system!.content), /图片未能载入/, "系统提示里要说明图片没载入");
    assert.equal(String(system!.content).includes(IMAGE_UNAVAILABLE_NOTICE), true);
    assert.match(reply.text, /无法确认/);
  } finally {
    globalThis.fetch = original;
  }
});

test("服务端接受图片时：只发一次请求，不追加任何提示", async () => {
  const original = globalThis.fetch;
  const bodies: WireBody[] = [];
  globalThis.fetch = (async (_url: string, init?: { body?: string }) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as WireBody;
    bodies.push(body);
    return new Response(
      JSON.stringify({ choices: [{ message: { content: "图中有 4 颗骰子" } }], usage: {} }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;

  try {
    const reply = await makeProvider().chat(withImage);

    assert.equal(bodies.length, 1, "图片可用时不该重试");
    const system = bodies[0]!.messages.find((message) => message.role === "system");
    assert.equal(String(system!.content).includes("图片未能载入"), false, "正常视觉路径不能加提示");
    assert.equal(reply.text, "图中有 4 颗骰子");
  } finally {
    globalThis.fetch = original;
  }
});

test("纯文本请求行为不变：不加提示、不重试", async () => {
  const original = globalThis.fetch;
  const bodies: WireBody[] = [];
  globalThis.fetch = (async (_url: string, init?: { body?: string }) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as WireBody;
    bodies.push(body);
    return new Response(
      JSON.stringify({ choices: [{ message: { content: "42" } }], usage: {} }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;

  try {
    const reply = await makeProvider().chat({
      messages: [
        { role: "system", content: "你是助手" },
        { role: "user", content: "1+1 等于几" },
      ],
      tools: [],
    });

    assert.equal(bodies.length, 1);
    const system = bodies[0]!.messages.find((message) => message.role === "system");
    assert.equal(String(system!.content), "你是助手", "无图请求不能改动 system 内容");
    assert.equal(reply.text, "42");
  } finally {
    globalThis.fetch = original;
  }
});

test("图片被拒但不是多模态错误时不降级（照常抛出）", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ error: { message: "rate limited" } }), {
      status: 429,
      headers: { "content-type": "application/json" },
    })) as typeof fetch;

  try {
    await assert.rejects(() => makeProvider().chat(withImage));
  } finally {
    globalThis.fetch = original;
  }
});