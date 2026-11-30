# DeepSeek V4.1 Flash 特点摘要

整理日期：2026-11-30　信息来源：DeepSeek 官方 API Docs / 官网新闻、Hugging Face 模型卡、阿里云百炼文档、36氪与机器之心报道

## 一、发布情况
- 2026 年 9 月 10 日正式发布，同步上线网页端、App 与 API；10 月更新为 V4.1-Flash-1017 版本。
- 定位：全新模型结构系列中「最小尺寸」的型号，官方称性能、费用、速度、总用时全面超越 V4 Pro，并计划有序下线 V4 Pro（9 月 14 日 12:00 起 `deepseek-v4-pro` 请求路由到 V4.1 Flash 并按新价计费）。
- 开源：权重发布于 HuggingFace（deepseek-ai/DeepSeek-V4.1-Flash），附技术报告 PDF。
- API 模型名：`deepseek-flash`；旧的 `deepseek-v4-flash`、`deepseek-v4-flash-vision-exp` 暂时路由到新模型。

## 二、架构：非对称 Causal Encoder-Decoder（CED）
- 总参数 552B 的 MoE；40 层 Transformer = 20 层因果编码器 + 20 层解码器。
- 输入/输出不对称：prefill 每 token 仅激活 8B，decode 激活 16B，大幅降低推理成本，特别适合「长输入、短输出」的 Agent 负载。
- 解码器全局 KV Cache 由编码器最终隐状态投影得到，而非逐层各自生成，这是减少缓存的关键。
- 其他组件：CSA2（压缩稀疏注意力 v2，层间共享 KV、复用 Top-K 索引）、分层稀疏索引器、FP4 主 KV 缓存（每 token 约 890 字节）、SWA Bounded Replay、Single-Pass mHC、Engram 条件记忆（196B 参数稀疏访问）、DSpark 投机解码；每层 1 个共享专家 + 384 路由专家，每 token 激活 6 个。
- 预训练：从零训练于 45T token 多模态语料，64K 序列下训练稀疏注意力，在 34T token 时扩展到 1M 上下文。

## 三、KV Cache 压缩
- 相比上一代：HBM 需求降至 1/4，SSD 需求降至 1/8；相对初代模型 KV Cache 累计缩小 437 倍。
- 效果：长上下文/多轮 Agent 任务成本大幅下降，缓存命中费用占比高的场景受益最大；社区测到约 400 token/s 且速度不随上下文长度明显衰减（权重读取成为瓶颈）。

## 四、能力与规格
- 原生多模态：输入支持 Text + Image，输出仅 Text；图片可用公开链接、Base64 或 Files API 传入。
- 上下文 1M token，最大输出 384K token（思考模式下同样）；最大思维链长度 384K。
- 支持 Function Calling、结构化输出/JSON Output、上下文缓存、联网搜索、Responses API；思考/非思考双模式，默认开启思考，强度分 low/high/max 三档。
- 部分不支持：前缀续写、批量推理、模型调优。

## 五、基准成绩（官方数据）
- GPQA Diamond 90.9；Codeforces 评级 3471；MathArena Apex 65.6；HLE（带工具）63.9。
- Terminal-Bench 2.1 90.6（V4-Pro 87.9）；Terminal-Bench 3.0 30.0、4.0 31.2（仍落后 Opus 5 的 43.3/51.8 与 GPT-5.6 Sol 的 34.4/39.9）。
- DeepSWE v1.1 74.2（略高于 Opus 5 的 74.0）；NL2Repo-Bench 65.4；SEC-Bench Pro 62.8；CyberGym 88.1；Automation-Bench 80.0；Agents' Last Exam 31.8。
- 结论：Coding / 软件工程 / Agent 类任务竞争力强，但 Terminal-Bench 3.0/4.0、GPQA、HLE 等仍与顶级闭源模型有差距。

## 六、1017 版本新增
- 提升「从零构建完整项目」能力（游戏开发、3D 建模等「许愿式编程」），基于自反馈强化学习；同时缩短运行时间与输出长度，达到性能—成本帕累托改进。
- 针对 DeepSeek Harness（需 0.2.1-rc.1+）、腾讯 CodeBuddy/WorkBuddy 优化。
- 开放自研 DeepSeek 搜索引擎的 Search / Fetch API，5 元/千次。

## 七、价格（峰谷定价，闲时为忙时一半）
- 官方口径（每百万 token）：闲时 缓存命中输入 0.02 元 / 未命中输入 1 元 / 输出 4 元；忙时 0.04 / 2 / 8 元。
- 相比 V4 Flash 同时段：缓存命中输入降 60%，未命中输入降约 33%，输出降约 11%。
- 阿里云百炼国际站（美元/百万 token）：输入 0.15（闲）/0.3（忙），输出 0.6/1.2，缓存命中输入 0.003/0.006。
- 限流示例（北京/新加坡等）：RPM 15000，TPM 1,200,000。

## 参考链接
- 官方发布：https://api-docs.deepseek.com/zh-cn/news/news260910
- 1017 版本：https://tech.ifeng.com/c/8xIZ18XToYQ
- HuggingFace：https://huggingface.co/deepseek-ai/DeepSeek-V4.1-Flash
- 阿里云百炼：https://www.alibabacloud.com/help/zh/model-studio/deepseek-v4-1-flash