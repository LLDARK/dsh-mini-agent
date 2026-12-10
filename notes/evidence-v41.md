# DeepSeek V4.1 Flash 官方发布公告要点

来源：DeepSeek API Docs 官方公告《DeepSeek-V4.1-Flash: Smarter, Faster, More Efficient》（发布页日期 2026-09-10）
原文链接：https://api-docs.deepseek.com/news/news260910

## 三条要点

1. **非对称结构，小成本大智能**：V4.1 Flash 是全新结构系列中最小尺寸的模型，原生支持视觉理解；552B 参数 MoE，采用新的 Causal Encoder–Decoder 非对称结构，输入仅 8B 激活、输出 16B 激活。配合新预训练方法与更大规模 RL 后训练，基准成绩超过包括 DeepSeek-V4-Pro 在内的旗舰模型，而成本明显低于同尺寸模型。

2. **KV Cache 大幅压缩，Agent 场景更省钱**：相比上一代，KV Cache 对 HBM 的需求降到 1/4、对 SSD 降到 1/8（相对初代模型已缩小 437 倍）。由于缓存命中费用在 Agent 成本中占比很高，这一压缩直接降低了 Agent 类任务的成本。

3. **已上线 API 并调整定价与旧模型路由**：模型名改为 `deepseek-flash` 即可调用；V4-Flash 与 V4-Flash-Vision-Exp 下线，旧模型名暂时路由到 V4.1 Flash。2026-09-14 04:00 UTC 起 `deepseek-v4-pro` 请求全部路由到 V4.1 Flash 并按 Flash 单价计费，直到 V4.1 Pro 上线；新价格 2026-09-10 04:00 UTC 生效，延续峰谷定价、闲时价为高峰价的一半。官方合作伙伴 WorkBuddy（含 CodeBuddy）与 OpenCode 已全量接入；模型权重与论文已在 Hugging Face 开源。