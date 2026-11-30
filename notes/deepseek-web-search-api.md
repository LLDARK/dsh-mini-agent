# DeepSeek 网页搜索 / 抓取 API 速查（来源：api-docs.deepseek.com，2026-11-29 抓取）

## 1. 两种用法
- **服务端联网工具**（对话场景，推荐 deepseek-flash）：在 tools 中声明 `deepseek_web_search` / `deepseek_read_url`，搜索与抓取都在服务端完成，客户端无需执行工具。
  - 关闭思考 → 普通联网搜索，带 citations 引用作答。
  - 开启思考 → 深度思考搜索：模型多步推理中 search / open_page / find_in_page，最多约 20 次工具调用。
  - `deepseek_read_url`：自动识别最后一条用户消息中的 URL（最多前 10 个）并阅读。
  - `tool_choice` 不能指定这两个工具；`tool_choice: none` 会关闭全部工具。
  - 模型通过服务端工具搜索不计费，只计 token。
- **原始 JSON API**（Agent / RAG 自建程序）：Search + Fetch，Bearer 鉴权，按成功请求计费。

## 2. Search API
`POST https://api.deepseek.com/v1/tools/search`
请求头：`Authorization: Bearer <Key>`、`Content-Type: application/json`

请求字段：
| 字段 | 类型 | 必填 | 默认 | 说明 |
|---|---|---|---|---|
| query | string | 是 | - | 1~128 字符，不能全空白，支持搜索语法 |
| count | int | 否 | 10 | 1~50 |
| ori_question | string | 否 | - | 用户原始问题，帮助理解意图 |
| localization | string | 否 | "" | 本地化 IP |
| need_content | bool | 否 | false | 是否返回网页正文到 content |

搜索语法：`site:`、`-site:`、`-关键词`、`-"短语"`、`"精确短语"`、`lang:zh,en`、`after:2025-01-01`、`before:2026-06-01`，可组合。

响应 results[] 字段：rerank_score(0~3，≥1.5 优质)、title、url、snippet(100~200字)、summary(600~800字)、content、site_name、site_icon、date(RFC3339 UTC)、authority(0~4，≥3 极权威)。

## 3. Fetch API
`POST https://api.deepseek.com/v1/tools/fetch`，body `{"url": "..."}`（≤8192 字符，HTTP/HTTPS，不能带用户名密码）。
响应：`{"title": "...", "content": "# Markdown 正文"}`。受目标站点可用性与访问策略影响。

## 4. 错误码
400 参数不合法 / 401 Key 无效 / 402 余额不足 / 403 Fetch 被安全策略拒绝 / 404 无可用内容 / 408 超时 / 413 过大 / 429 超 QPS / 500 内部错误 / 504 下游超时。
408、429、5xx 可等待重试；402 需充值；其它 4xx 不要重试。

## 5. 计费与限速
- Search、Fetch 均按成功请求计费：每 1000 次 5 元。失败、无结果、超时不计费；count 不影响单价。
- QPS（按账号）：Search 100，Fetch 25；Fetch 另有按目标域名的 QPS 限制。

## 6. 最小示例（Python）
```python
import requests
r = requests.post("https://api.deepseek.com/v1/tools/search",
    headers={"Authorization": "Bearer <Key>"},
    json={"query": "DeepSeek V4 模型 发布", "count": 5, "need_content": True})
r.raise_for_status()
for x in r.json()["results"]:
    print(x["title"], x["url"]); print(x["summary"])
```
