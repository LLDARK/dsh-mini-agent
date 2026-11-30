# DeepSeek V4.1 Flash 发布时间

检索日期：2026-11-30

## 结论
- **正式发布时间：2026 年 9 月 10 日**（北京时间，官网/App/API 全面上线）。
- **后续更新版本：V4.1-Flash-1017，2026 年 10 月 17 日**发布（模型快照以日期命名）。
- 截至 2026-11-09 尚无 V4.1 Pro；V4.1 系列目前只有 V4.1 Flash 一款。

## 关键时间线
| 日期 | 事件 |
| --- | --- |
| 2026-09-09 | 媒体援引官网消息，计划 9 月 10 日前后发布 V4.1 Flash |
| 2026-09-10 | V4.1 Flash 正式发布，定价同日 04:00 UTC 生效 |
| 2026-09-14 04:00 UTC | 全部 `deepseek-v4-pro` 请求改路由至 V4.1 Flash，按 Flash 价计费 |
| 2026-10-17 | 发布 V4.1-Flash-1017 升级版（性能升、成本降） |

## 发布要点
- 552B 参数 MoE；全新 Causal Encoder–Decoder 非对称架构，输入侧仅激活 8B、输出侧激活 16B。
- 原生多模态视觉理解；1M token 上下文，最大输出 384K。
- KV cache 占用降至上代 1/4 HBM、1/8 SSD。
- 退役 V4-Flash 与 V4-Flash-Vision-Exp，`deepseek-v4-flash` 等旧 id 暂时路由到 V4.1 Flash。
- 模型名定为不带版本段的 `deepseek-flash`；权重在 Hugging Face 开源（deepseek-ai/DeepSeek-V4.1-Flash）。

## 来源
1. DeepSeek 官网动态：https://www.deepseek.com/news/
2. DeepSeek API 文档公告（news260910）：https://api-docs.deepseek.com/news/news260910.md
3. 机器之心（网易转载）：https://m.163.com/dy/article/L6FLIARS0511AQHO.html
4. Morph 综述（V4.1 发布时间与 1017 更新）：https://www.morphllm.com/deepseek-v4-1
5. 钛媒体/DoNews：V4.1-Flash-1017 版本分析

> 注：除 9 月 10 日首发外，10 月 17 日的 1017 版本为同架构能力迭代，官方未命名为 V4.2。