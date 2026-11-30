# DeepSeek Search & Fetch API 文档摘要

来源：https://api-docs.deepseek.com/guides/search/ （官方文档，2026-11-30 抓取）

## 概述
- Search API：按 query 搜索网页，返回结构化结果，由 DeepSeek 自研搜索引擎驱动。
- Fetch API：抓取单个网页，以 Markdown 返回正文。
- 两者均为原始 JSON API，使用与 DeepSeek API 相同的 Bearer 鉴权。
- Base URL：https://api.deepseek.com
  - Search：POST /v1/tools/search
  - Fetch：POST /v1/tools/fetch
- 暂不支持图片搜索（图片搜索仅可通过联网工具使用）。

## 鉴权
请求头：Authorization: Bearer <DeepSeek API Key>；Content-Type: application/json

## Search 请求字段
- query（必填）：1~128 个 Unicode 字符，不能全为空白，支持查询操作符。
- count：返回条数，1~50，默认 10。
- ori_question：触发搜索的用户原始问题（1~128 字符），提升意图理解。
- localization：可选 IP 地址，用于本地化结果。
- need_content：是否返回正文 content，默认 false（此时 content 为空串）。
- 未知字段会被忽略。

## 查询操作符
site: / -site: / - / -"..." / "..." / lang: / after: / before:，可组合使用。

## Search 响应字段（results 数组）
- rerank_score：0~3 相关性评分，≥1.5 为优质结果。
- title、url、snippet（100~200 字）、summary（600~800 字）、content（正文）。
- site_name、site_icon、date（UTC RFC 3339）、authority（0~4，-1 未知，≥3 极权威）。

## Fetch 请求/响应
- 请求：url（必填，≤8192 字符，HTTP/HTTPS，不含用户名密码）。
- 响应：title、content（Markdown 正文）。

## 错误码
400 请求无效 / 401 密钥无效 / 402 余额不足 / 403 安全策略拒绝 / 404 无法获取内容 / 408 超时 / 413 请求体过大 / 429 QPS 超限。错误格式兼容 OpenAI。

## 补充（第三方报道，非官方）
定价约 $0.75 / 千次成功请求，每端点独立 5 QPS，仅 HTTP 200 且有结果的请求计费。
