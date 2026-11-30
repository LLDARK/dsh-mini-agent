# DeepSeek-V4.1-Flash 速览

> 说明：以下内容整理自本次对话中给出的模型信息摘要，参数与价格以官方文档为准（api-docs.deepseek.com / HuggingFace 模型页）。

## 一句话定位

DeepSeek 于 2026 年 9 月 10 日发布的新架构系列中尺寸最小的"轻量旗舰"，10 月 17 日升级为 V4.1-Flash-1017 版本（API 模型名统一为 `deepseek-flash`）。

## 核心参数

| 项目 | 规格 |
| --- | --- |
| 总参数 | 552B MoE + 196B Engram 条件记忆参数 |
| 专家结构 | 每层 1 个共享专家 + 384 个路由专家，每 token 激活 6 个路由专家 |
| 架构 | Causal Encoder–Decoder（CED），40 层 = 20 层因果编码器 + 20 层解码器 |
| 非对称激活 | Prefill 约 8B / token；Decode 约 16B / token（上一代 V4-Flash 为 284B 主干、13B 激活） |
| 注意力 | 前两层滑动窗口（SWA），其余为压缩稀疏注意力 CSA2 + 分层稀疏索引器；KV 用 FP4 存储，每 token 约 890 字节 |
| 显存效率 | KV Cache 为上一代的 1/4 HBM、1/8 SSD；4K→1M 上下文，单 token 解码 FLOPs 仅增约 25% |
| 多模态 | 原生多模态，DeepSeek-ViT 视觉编码器 + 两层 MLP 投影，文本图像预训练起联合处理 |

## 上下文与输出

- 上下文窗口：1,000,000 tokens（思考模式同样 1M）
- 最大输出：384K tokens（393,216），思维链最长同为 393K
- 思考强度：low / high / max 三档，默认开启思考
- 能力：Function Calling、结构化输出、上下文缓存、联网搜索

## 跑分（首发版 → 1017 版）

- GPQA Diamond：90.9
- Codeforces 评级：3471
- MathArena Apex：65.6
- Terminal-Bench 2.1：90.6；3.0：30.0 → 4.0 提升至 42.3
- DeepSWE v1.1：74.2 → 77.0
- HLE（无工具）：36.8 → 42.6
- 1017 版同时缩短了任务运行时间与输出长度，主打"性能–费用帕累托最优"

## 价格（￥/百万 tokens，官网峰谷定价）

| 时段 | 缓存命中输入 | 缓存未命中输入 | 输出 |
| --- | --- | --- | --- |
| 闲时 | 0.02 | 1 | 4 |
| 忙时 | 0.04 | 2 | 8 |

- 缓存命中输入较上一代降 60%
- 整体显著便宜于 V4-Pro，官方已把 V4-Pro 请求逐步路由到它

## 获取方式

- API：DeepSeek 平台直接调用 `deepseek-flash`
- 开源权重：HuggingFace / ModelScope，MIT 协议
- 第三方平台：阿里云百炼、火山方舟、腾讯云 ADP 等，模型名如 `deepseek-v4-1-flash-261017`

## 参考链接

- HuggingFace 技术页：https://huggingface.co/deepseek-ai/DeepSeek-V4.1-Flash
- 官方公告：https://api-docs.deepseek.com/news/news260910/