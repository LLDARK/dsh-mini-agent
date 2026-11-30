# DeepSeek V4.1 Flash 速览

DeepSeek V4.1 Flash 是深度求索（DeepSeek）在 2026 年 9 月 10 日发布的开源轻量级旗舰大模型，也是其全新模型架构系列中尺寸最小的型号。2026 年 10 月 17 日推出小版本迭代（1017），是目前多数平台主推的版本。

## 一、架构：省算力的“非对称”设计

- **552B 总参数的 MoE（混合专家）模型**，首次采用 Causal Encoder–Decoder（CED，因果编码器-解码器）结构，输入、输出不对称：
  - 输入只激活 **8B** 参数
  - 输出激活 **16B**
  - 每个 token 的实际计算量远低于同尺寸模型，成本因此大幅压低。
- **原生多模态视觉理解**：视觉与文本 embedding 从预训练一开始就联合训练，不像早期的 V4 Flash Vision Exp 那样后期再补。不过输出仍然只有文本。
- **上下文**：1M token 输入、最高 384K 输出（火山方舟等平台默认 max_tokens 为 128K）。
- **KV Cache 大幅压缩**：相比上一代，HBM 占用降到 1/4、SSD 占用降到 1/8；相对初代模型累计缩小约 437 倍。长上下文与 Agent 多轮任务的成本因此显著下降。

## 二、定位与能力

定位是低价、高吞吐的 **Agent 与编程模型**，面向编码、终端操作、computer-use、长程多步任务和长文档分析。

官方称多项基准超过自家 V4-Pro：

| 基准 | V4.1 Flash | V4-Pro |
| --- | --- | --- |
| Codeforces 评级 | 3471 | 3348 |
| Terminal-Bench 2.1 | 90.6 | — |
| GPQA Diamond | 90.9 | — |
| Agents' Last Exam | 31.8 | 25.7 |

第三方评测（BenchGecko）给出的综合分约 55.9：强在推理和 Agent，世界知识相对弱。也有评测方指出，它在知识密度和极复杂的 agentic 工作流上仍不如大尺寸旗舰——这符合 MoE 小激活模型的预期。

## 三、怎么用

### 官方 API
- 模型名改成 `deepseek-flash` 即可。
- 价格已下调，仍保留峰谷定价：闲时价格为高峰时段的五折。

### 第三方云平台
- **阿里云百炼**：闲时输入 $0.141、输出 $0.565 / 百万 tokens；忙时翻倍；缓存命中输入仅 $0.003–0.006。
- **火山方舟**：`deepseek-v4-1-flash-261017`；另有同权重、更便宜但更慢的 economy 版。
- **OpenRouter**：约 $0.036 / $0.50 每百万 tokens。

### 旧型号退役
- V4 Flash 与 V4 Flash Vision Exp 已下线，`deepseek-v4-flash` 等旧模型名会暂时路由到 V4.1 Flash。
- V4-Pro 也在逐步下线：2026 年 9 月 14 日起，请求全部转由 V4.1 Flash 承接，按 V4.1 Flash 计价。

### 权重
开源（MIT 类许可），Hugging Face 上可下载，配套有技术报告。

## 四、参考链接

- 官方发布说明：https://api-docs.deepseek.com/zh-cn/news/news260910/
- 模型权重与论文：https://huggingface.co/deepseek-ai/DeepSeek-V4.1-Flash

## 五、一句话总结

DeepSeek V4.1 Flash 用“大参数池 + 极小激活量 + 强压缩 KV 缓存”换来高性价比：以接近甚至更低的价格提供接近旗舰的编程与工具调用能力，代价是世界知识和超大模型才有的那种深度推理稍逊。