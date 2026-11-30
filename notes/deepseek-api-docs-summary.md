# DeepSeek API 文档摘要（来源：api-docs.deepseek.com）

## 1. 兼容性
- DeepSeek API 采用与 OpenAI / Anthropic 兼容的格式，可直接用对应 SDK 或兼容软件访问。
- base_url（OpenAI）：https://api.deepseek.com
- base_url（Anthropic）：https://api.deepseek.com/anthropic
- 认证：HTTP Bearer Auth（Authorization: Bearer ${DEEPSEEK_API_KEY}）

## 2. 模型
- deepseek-flash（已升级为 DeepSeek-V4.1-Flash-1017，调用方式不变）
- deepseek-v4-pro
- 旧名 deepseek-v4-flash、deepseek-v4-flash-vision-exp 仍可调用，但由 V4.1-Flash-1017 提供服务并按 Flash 价格计费。

## 3. 主要接口
| 协议 | 接口 |
|---|---|
| Chat Completions | POST https://api.deepseek.com/chat/completions |
| Responses | POST https://api.deepseek.com/responses |
| Messages（Anthropic） | POST https://api.deepseek.com/anthropic/v1/messages |

- Responses API 无状态：服务端不存储响应与会话，多轮需客户端回传完整 input 历史。

## 4. 关键参数
- thinking: {"type": "enabled"} 开启思考模式；reasoning_effort: low / high / max（默认 high）。
- max_tokens：非思考默认 8K，思考默认 64K（max 时 128K）。
- temperature 0~2；response_format {"type":"json_object"} 启用 JSON 模式。
- stream / stream_options（流式时最后一块含 usage）。
- user_id：用于内容安全、KVCache 隔离与调度隔离。
- 前缀续写（prefix）需 base_url 使用 /beta。

## 5. Chatbot 能力（全家桶）
- 联网搜索：deepseek_web_search 工具（非思考模式自动搜索并附引用；思考模式为深度思考搜索）。
- 阅读链接：deepseek_read_url 工具，自动抓取消息中链接内容。
- 文件输入：PDF / Word / PPT / 图片解析。
- 模型内容安全：safety_check {"level":"high"}。
- 会话标题：title {"enabled": true}。
- 语音：ASR / TTS。
- 注意：声明 web_search / read_url、safety_check=high 或开启 title 时，temperature、top_p、stop、seed、n 等参数由服务端决定，传入值被忽略。

## 6. 其他
- 支持接入 Claude Code、GitHub Copilot、OpenCode 等 Agent 工具。
- DeepSeek Harness 开发者预览版开放测试。
- 技术支持：api-service@deepseek.com
