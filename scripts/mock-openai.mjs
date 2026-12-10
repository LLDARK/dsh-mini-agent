/**
 * scripts/mock-openai.mjs —— 本地假模型服务，只为了端到端验证协议。
 *
 * 行为是确定的，不依赖网络也不花钱：
 *   第 1 次请求 → 返回一个 write_file 调用（写 answer.txt）
 *   之后每次请求 → 返回最终答案文本
 *
 * 这样一次自测就能把所有协议细节都走一遍：工具调用往返、文件落盘、
 * 产物收集、轨迹投影、结果块格式。
 */
import { createServer } from "node:http";

const FINAL_ANSWER = "19 与 23 的和是 42。";

function send(response, status, payload) {
  const body = JSON.stringify(payload);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
  });
  response.end(body);
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", reject);
  });
}

/**
 * 启动假服务。
 * @param {{ requireAuth?: boolean }} [options]
 * @returns {Promise<{ url: string, requests: any[], close: () => Promise<void> }>}
 */
export async function startMockServer(options = {}) {
  const requests = [];
  const server = createServer(async (request, response) => {
    if (request.method !== "POST" || !request.url.endsWith("/chat/completions")) {
      send(response, 404, { error: { message: "not found" } });
      return;
    }
    if (options.requireAuth !== false) {
      const auth = request.headers.authorization ?? "";
      if (!/^Bearer \S+/.test(auth)) {
        send(response, 401, { error: { message: "missing bearer token" } });
        return;
      }
    }

    let payload;
    try {
      payload = JSON.parse(await readBody(request));
    } catch {
      send(response, 400, { error: { message: "invalid json" } });
      return;
    }
    requests.push({ ...payload, headers: { authorization: request.headers.authorization ?? "" } });

    const messages = Array.isArray(payload.messages) ? payload.messages : [];
    const sawToolResult = messages.some((message) => message.role === "tool");

    if (!sawToolResult && Array.isArray(payload.tools) && payload.tools.length > 0) {
      send(response, 200, {
        id: "mock-1",
        choices: [
          {
            index: 0,
            finish_reason: "tool_calls",
            message: {
              role: "assistant",
              content: "",
              tool_calls: [
                {
                  id: "call_mock_1",
                  type: "function",
                  function: {
                    name: "write_file",
                    arguments: JSON.stringify({ path: "answer.txt", content: "42" }),
                  },
                },
              ],
            },
          },
        ],
        usage: { prompt_tokens: 120, completion_tokens: 24 },
      });
      return;
    }

    send(response, 200, {
      id: "mock-2",
      choices: [
        {
          index: 0,
          finish_reason: "stop",
          message: { role: "assistant", content: FINAL_ANSWER },
        },
      ],
      usage: { prompt_tokens: 200, completion_tokens: 12 },
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const url = `http://127.0.0.1:${address.port}/v1`;

  return {
    url,
    requests,
    close: () =>
      new Promise((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
  };
}