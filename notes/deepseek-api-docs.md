# DeepSeek API 文档速记（抓取于 2026-11-30）

来源：https://api-docs.deepseek.com/

## 基础配置
- base_url（OpenAI 格式）：https://api.deepseek.com
- base_url（Anthropic 格式）：https://api.deepseek.com/anthropic
- 鉴权：Authorization: Bearer $DEEPSEEK_API_KEY（或 x-api-key）
- 模型：deepseek-flash（由 DeepSeek-V4.1-Flash-1017 提供）、deepseek-v4-pro
- 兼容 OpenAI / Anthropic SDK 及生态工具（Claude Code、GitHub Copilot、OpenCode 等）

## 主要接口
1. Chat Completions：POST /chat/completions
   - 非流式/流式（stream: true）
   - 思考模式：thinking: {type: "enabled"} + reasoning_effort: high
2. Responses API：POST /responses（新，供 Codex 等使用）
   - 无状态，多轮需在 input 中回传完整历史
   - 支持 message/function_call/reasoning/web_search_call 等 item
3. Messages API（Anthropic 兼容）：POST /anthropic/v1/messages
   - 需回传完整 assistant 内容（含 thinking 块与 tool_use 块）
4. 全家桶应用 API：联网搜索、文件输入、阅读链接、模型安全、ASR、TTS

## 参数要点
- 温度：deepseek-flash 思考模式默认 1.0，低于 0.95 按 0.95 处理；非思考模式恒为 1.0
- deepseek-v4-pro 思考模式启用工具调用时温度恒 0.95，否则 1.0
- max_output_tokens 含可见输出 + 思维链 token
- 流式：Responses API 以 response.completed/incomplete/failed 结束，无 [DONE]

## 调用示例（Python）
```python
from openai import OpenAI
client = OpenAI(api_key=os.environ["DEEPSEEK_API_KEY"], base_url="https://api.deepseek.com")
resp = client.chat.completions.create(
    model="deepseek-flash",
    messages=[{"role": "user", "content": "Hello"}],
    stream=False,
    reasoning_effort="high",
)
print(resp.choices[0].message.content)
```