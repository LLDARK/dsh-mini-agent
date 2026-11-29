# DeepSeek Search API 笔记

来源：https://api-docs.deepseek.com/api/search.md

## 端点
- `POST https://api.deepseek.com/v1/tools/search`（operationId: search）

## 认证
- `Authorization: Bearer <API_KEY>`

## 请求体（JSON，query 必填）
- `query` (string, 必填)：1–128 字符，支持 `site:`、`-site:`、引号短语等操作符
- `count` (int, 可选)：1–50，默认 10
- `ori_question` (string, 可选)：触发搜索的原始问题，1–128 字符，可提升查询理解
- `localization` (string, 可选)：用于本地化结果的 IP，默认空
- `need_content` (bool, 可选)：是否返回页面正文到 content，默认 false

## 响应 200（results 数组，可能为空）
每条结果字段：
- `rerank_score`：0–3 相关性分，≥1.5 视为高质量
- `title`、`url`
- `snippet`：100–200 字短摘要（UI 展示）
- `summary`：600–800 字长摘要（给模型读）
- `content`：页面正文，need_content=false 时为空
- `site_name`、`site_icon`（可为 null）
- `date`：RFC3339 UTC 发布时间（可为 null）
- `authority`：0–4 权威等级，-1 未知，≥3 为高权威

## 示例（curl）
```bash
curl --silent --show-error --max-time 60 "https://api.deepseek.com/v1/tools/search" \
  --header "Authorization: Bearer ${DEEPSEEK_API_KEY}" \
  --header "Content-Type: application/json" \
  --data '{"query":"DeepSeek API documentation","count":1,"need_content":false}'
```

## 示例（Python）
```python
import os, requests
r = requests.post("https://api.deepseek.com/v1/tools/search",
    headers={"Authorization": f"Bearer {os.environ['DEEPSEEK_API_KEY']}"},
    json={"query": "DeepSeek API documentation", "count": 1, "need_content": False},
    timeout=60)
r.raise_for_status()
for x in r.json()["results"]:
    print(x["title"], x["url"]); print(x["summary"])
```
