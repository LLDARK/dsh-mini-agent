# DeepSeek V4.1 Flash 特点（2026-09-10 发布）

来源：DeepSeek API Docs 发布公告、Hugging Face 模型卡、阿里云百炼文档、C114/36kr 报道

## 1. 非对称架构：小成本大智能
- 552B 总参数 MoE，全新 Causal Encoder-Decoder（CED）结构：20 层因果编码器 + 20 层解码器。
- 输入输出不对称：prefill 每 token 仅激活 8B，decode 激活 16B，同尺寸模型里成本显著更低。
- 新预训练方式 + 更大规模强化学习后训练，基准上超越 DeepSeek-V4 Pro 等旗舰。
- 每层 MoE：1 个共享专家 + 384 个路由专家，每 token 激活 6 个。

## 2. KV Cache 极致压缩
- 采用 Compressed Sparse Attention 2（CSA2）、SWA Bounded Replay、FP4 主 KV 缓存、Engram 条件记忆（196B 参数）、DSpark 推测解码。
- 全局 KV 降至约 890 字节/token，约为 V4-Flash 的 1/4；对 HBM 需求 1/4、SSD 1/8；相对初代累计缩小 437 倍。
- 直接降低 Agent 场景中缓存命中费用。

## 3. 原生多模态
- 视觉编码器 DeepSeek-ViT（2D-RoPE、3×3 pixel-unshuffle）+ 两层 MLP projector，图文从一开始联合预训练。
- 输入模态 Text/Image，输出 Text；可描述图片、识别截图文字、分析图表。

## 4. 规格与能力
- 上下文 1M token，最大输出 384K（393216）。
- 支持 Function Calling、结构化/JSON 输出、联网搜索、上下文缓存、Responses API；前缀续写、批量推理、微调不支持。
- 思考/非思考双模式，默认开启思考，强度 low/high/max。

## 5. 基准表现（节选）
- GPQA Diamond 90.9、Codeforces 3471、MathArena Apex 65.6
- Terminal-Bench 2.1 90.6、TB 3.0 30.0、DeepSWE v1.1 74.2、HLE(w/tools) 63.9

## 6. 价格与生态
- 峰谷定价，闲时为高峰半价；缓存命中输入较上代降 60%。
- 已上线 DeepSeek API（模型名 deepseek-flash，旧名兼容路由）、阿里云百炼、Hugging Face 开源（含技术报告）。
- 因全面超越 V4 Pro，官方计划有序下线 V4 Pro。