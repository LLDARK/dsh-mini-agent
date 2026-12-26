# Geass / agent-harness-core 架构说明

> 更新时间：2026-12-27
> 依据：`README.md`、`package.json`，以及 `src/core/` 下的实际源码
> （`agent-loop/index.ts`、`crawler-profile.ts`、`bench/run.ts`、`bench/prompt.ts`、`tools/`、`session/`、`agent/index.ts`）。

## 1) 项目定位

Geass 是 **DeepSeek Harness（`dsh`）核心运行机制的最小实现**（`package.json` 里包名
`agent-harness-core`，版本 0.1.0，private）。目标是把「模型 + 工具 + 会话 + 循环」
这四件事跑到能真实完成联网检索任务的程度，而不是做一个通用产品框架。

两种运行形态：

- **交互式命令行 agent**：`Geass` / `Geass "目标"` / `npm run demo`，终端聊天或跑单次任务，
  默认走 `crawler` 口径（`CRAWLER_PROFILE`）。
- **无头运行入口**：`src/bench.ts` → `dsh.exe`，遵循 Harness Bench 的固定 Argv 契约
  （`--baseurl --key prompt "<提示词>"`），stdout 输出 `<hb_result>` 结果块
  （answer / outputs / trace），并配套轨迹 jsonl、产物收集、预检与自测。

一句话：**它是一个可被外部评测体系直接调用的 agent 运行时内核**，附带一套为
「答对且省 token / 省时间」打磨过的提示词、循环策略与终稿质量闸门。

## 2) 技术栈

| 层面 | 选型 |
|---|---|
| 语言 / 运行时 | TypeScript（纯 ESM），Node.js ≥ 22 类型 |
| 开发期执行 | `tsx` 直接跑 `.ts`（`demo` / `crawl` / `test` / `bench:dev`） |
| 类型检查 | `tsc --noEmit`（`npm run typecheck`） |
| 测试 | Node 内置 test runner：`tsx --test tests/*.test.ts`（当前 292 项） |
| 打包 / 交付 | `scripts/build-bench.mjs`（esbuild → `dist/bench.mjs`）；`tools/DshLauncher.cs` → `dsh.exe` |
| 模型接入 | OpenAI 兼容 `chat/completions`，`LlmProvider` 抽象；默认百炼端点 + `deepseek-v4.1-flash`；测试用 `ScriptedProvider` |
| 联网工具 | `web_search`（bing / so(360) / serper / tavily / deepseek / fusion）、`fetch_page`、`crawl_site`、`enumerate_list`、`view_image`、`ocr` 等 |
| 持久化 | 只追加 JSONL 事件流，`.harness/sessions/<id>.jsonl` |
| 配置 | `.env` 加载器（`core/env.ts`），`.env` 的值覆盖同名环境变量 |

设计上刻意**不引入框架**：循环、会话、工具协议都是自己实现的，换 provider 或换搜索引擎只改对应文件。

## 3) 工具面（当前）

`createCrawlerRegistry()`（`src/core/crawler-profile.ts`）是默认工具面：

| 工具 | 作用 | 备注 |
|---|---|---|
| `web_search` | 多后端联网搜索 | 后端 bing / so / serper / tavily / deepseek / fusion；`SEARCH_BACKEND` 或调用参数选后端，`SEARCH_FUSION_EXCLUDE` 可排除某些后端（逗号分隔） |
| `fetch_page` | 内置抓取器：HTML → 正文 + 图片直链 | `offset` 续读；页面主要图自动附上（下一轮可见）；PDF / 被反爬拦截自动走文档抽取；**超时 15s** |
| `crawl_site` | 持久爬取任务（BFS / robots / 限速 / 并发 / 去重 / 断点续爬 / refresh 增量 / fields） | 超时 120s |
| `crawl_status` | 只读查看 crawl 的检查点进度 | |
| `extract_links` | 批量抽页面链接 | |
| `enumerate_list` | 翻页枚举列表页（关键词 / 日期过滤） | |
| `view_image` | 打开图片给多模态模型看（不是 OCR） | |
| `ocr` | 本地 Tesseract OCR：图片 / 文字层 PDF / 扫描版 PDF（最多 5 页） | 需要本机 Tesseract + Python(PyMuPDF) |
| `youtube` | 查 YouTube 频道视频、按播放量排序 | 超时 150s |
| `read_file` / `write_file` | 工作区文件读写（受 scope 沙箱约束） | |
| `render_page` | 无头浏览器渲染页面 | **bench 侧关闭**（会被平台网络检测误判） |

另外 `image_search` / `web_fetch` / `list_dir` 只有显式 `allow` 才注册；
旧的 `createDefaultRegistry()`（`profile:"default"`）仍保留。

### 3.1 渐进式披露（load_tools）

- 交互（crawler profile）：首轮只暴露核心 6 个
  （`web_search`、`fetch_page`、`crawl_site`、`crawl_status`、`read_file`、`write_file`）+ `load_tools`；
  其余（`extract_links`、`enumerate_list`、`view_image`、`ocr`、`youtube`、`render_page`）
  调 `load_tools` 启用。
- **无头 bench：`progressiveTools:false`** → `createBenchRegistry()` 的 11 个工具
  （`renderPage:false`）直接全量可见，**没有 `load_tools` 元工具**。
  （曾因 coreTools 配置被注释掉导致「只剩 load_tools」，现已修，见 git log。）

### 3.2 工具超时

- `ToolRegistry` 默认超时 20s（`KUN_TOOL_TIMEOUT_MS` 可覆写），单项可用 `Tool.timeoutMs` 覆盖：
  `fetch_page` **15s**、`crawl_site` 120s、`ocr` 120s、`youtube` 150s、`render_page` 40s。
- 同一个站点连续失败 2 次（`HOST_FAILURE_HINT_THRESHOLD`）后，失败结果里会追加 hint
  提示换源。同参重复调用由 `LoopGuard` 熔断（允许重试一次，第三次才算打转）。

## 4) 预算与配置

`CRAWLER_PROFILE`（`src/core/crawler-profile.ts`）是交互与跑分的公共默认：

```ts
{
  maxInputTokens: 100_000,
  keepRecentMessages: 16,
  maxTurns: 24,
  searchBudget: 24,
  toolFreeGuard: false,
  rejectGiveUp: false,
  deliverables: true,
  progressiveTools: true,
}
```

`createAgent()` 默认 `profile:"crawler"`，用上面的 profile + `CORE_TOOLS`。
**bench（`bench/run.ts`）显式覆盖**：`deliverables:false`、`saturationNudge:false`、
`rejectGiveUp:true`、`toolFreeGuard:true`、`persistReasoning:true`、`progressiveTools:false`、
`maxInputTokens:100_000`、`keepRecentMessages:16`，`maxTurns` 默认 24、`searchBudget` 24。

### 4.1 无头模式的时间预算

`DSH_BENCH_TASK_TIMEOUT_MS`（毫秒，>10s 才生效）→ `T`，默认 `180000`。

```
deadlineAt        = startedAt + T − 8_000
finalReserveMs    = min(55_000, max(12_000, round(T × 0.3)))
outOfTime 阈值     = deadlineAt − finalReserveMs   // 到点后不再用工具，直接最终作答
backstop 硬中止    = T − 4_000
模型单次请求超时    = 50_000（provider 层，maxRetries 2，temperature 0.1）
```

- `T=180000`：outOfTime ≈118s、deadlineAt 172s、硬中止 176s。
- 本机当前 `.env`：`DSH_BENCH_TASK_TIMEOUT_MS=174000`
  → outOfTime ≈113.8s、deadlineAt 166s、硬中止 **170s**（平台上限 180s）。

### 4.2 时间护栏（deadline guard）

- **正常轮**的 `provider.chat` 带一个 `AbortController` 计时器，到 `deadlineAt − finalReserveMs`
  就 abort → 捕获后转入 `finalTurn`（用剩余预算做最后一次、不带工具的作答），返回 completed。
- **每个工具调用**的 signal 也带 `AbortSignal.timeout(到阈值的毫秒数)`；到点自动取消；
  已过阈值就 `appendCancelledCall` 不再执行。
- 外部 signal 的取消仍按 `cancelled` 处理，不混淆。
- 因此：即使一次模型响应跨过 outOfTime 阈值，也只是被截断并转收尾，不会拖到 backstop。

## 5) 核心循环的数据流

`AgentLoop.run(goal)`（`src/core/agent-loop/index.ts`）里，**循环自身不保存对话状态**，
所有状态都在 `Session` 的事件流里（可中断、重放、分叉）。

### 5.1 单轮流水线

```
for turn in 1..maxTurns
  ├─ signal.aborted → cancelled
  ├─ outOfTime()（deadlineAt − finalReserveMs）→ finalTurn（不用工具）→ completed
  ├─ turn >= maxTurns → finalTurn → max-turns
  ├─ repairIfNeeded()            // 补齐上次悬空的 tool_call
  ├─ prepare(goal)               // 事件流投影成 ChatMessage[]，按 maxInputTokens 压缩
  │                              //   保留最近 keepRecentMessages 条，折叠旧工具结果
  ├─ provider.chat({messages, tools: visibleSchemas()}, turnSignal)
  │      · turnSignal = 外部 signal + 到 outOfTime 阈值的计时器（见 4.2）
  │      · 被这个计时器中断 → finalTurn → completed
  ├─ session.append({type:"assistant.message", text, toolCalls, reasoning?})
  ├─ 没有 toolCalls（模型想收尾）：
  │      → 终稿质量闸门（见 6），命中任意一条就 append user 提示 + turn -= 1 → continue
  │      → 全过：turn.end{completed} → return RunResult
  └─ 有 toolCalls：逐个执行
         · 已中断 → appendCancelledCall（仍要补 result）
         · 超预算 / 同参重复 → 直接回一条 [预算] 结果
         · executeTool：registry.execute（JSON 解析 → 必填校验 → 超时/取消包裹）
         · toolSignal = 外部 signal + 到 outOfTime 阈值的计时器
         · append tool.result；write_file 成功的路径进 files
         · 只搜不抓的 nudge、搜索无新链接的 nudge（saturationNudge，bench 关）
```

`RunResult = { text, turns, toolCalls, reason, files, links }`。

### 5.2 出口

| 出口 | 触发 |
|---|---|
| `completed` | 模型不再调工具且过闸门；或 outOfTime / 截止中断后的 finalTurn 成功 |
| `max-turns` | 跑满 maxTurns |
| `error` | 模型调用异常（先补齐悬空调用，再 finalTurn 兜底） |
| `cancelled` | 外部 AbortSignal |

## 6) 终稿质量闸门（answer gates）

模型给出最终回答后、真正 `return` 之前，会按题面做自动检查；不合格就**打回一轮**
（往 session 里插一条 user 提示，`turn -= 1`，continue；同一类每题最多一次）。
所有闸门都先看 `canNudge = enoughTimeForNudge()`：**当前 `NUDGE_MIN_REMAINING_MS = 0`**，
只要还没到 outOfTime（默认 T=180000 时约 118s；本机 T=174000 时约 113.8s）就允许打回（30s 门槛设过又撤了，因为会拦掉最该救的题）。

| 触发条件（摘要） | 打回要求 |
|---|---|
| `toolFreeGuard`：零工具事实答案 | 先检索核验 |
| `rejectGiveUp`：说「没找到 / 无法确定」 | 给最可能结论 |
| 一次页面都没打开（`unverifiedNudgeSent`） | 打开候选页或标注二手 |
| 答案里的专名不在本次证据里（`entityNudgeSent`，已过滤英文常用词/格式词） | 核实或删掉 |
| 数据日期比题目旧（`staleNudgeSent`） | 换更新来源 |
| 表格 NA / 空格 >15% 且 ≥6 格（`tableGateSent`） | 用 crawl_site / enumerate_list / fetch_page 补全 |
| 表头列名缺 / 年份区间行数不足（`tableShapeGateSent`） | 按题目列名对齐、补齐年份行 |
| 图片题但没用 `view_image` / `ocr`（`imageGateSent`） | 读图 → 写实体词 → search 核实 |
| 多线索 / 多条件题（`clueGateSent`） | 逐条列条件、逐条 ✓/✗/? 核验 |
| 答案带「推测 / 未核实 / 如果…那么…」（`guessGateSent`） | 再搜 2–3 组词核实 |
| 枚举题（所有 / 全部 / 有哪些）清单 <3 条（`enumerationNudgeSent`） | 先列权威候选全集 |
| 全量 / 表格题没用过 `enumerate_list` / `crawl_site`（`listToolGateSent`） | 用列表 / 批量爬工具翻完整 |
| 非表格题答案 ≥260 字（`verbosityGateSent`） | 只给答案，删过程/解释 |

（还有原有的 deliverables 缺失补一轮等；所有闸门都是一次性 flag，不会死循环。）

## 7) 三条不变式

1. **事件是事实，消息是视图**：`Session` 只追加；`projectEvents()` 投影；压缩、分叉、UI、
   轨迹回放都读同一份事件。
2. **配对不可破**：`assistant.tool_calls` 与 `tool.tool_call_id` 必须成对；任何异常 / 取消 /
   超预算路径都必须补 result（`repair.ts` + `closePendingCalls()`），否则严格提供商直接 400。
3. **多重预算兜底**：轮数（maxTurns）+ 墙钟（deadlineAt / finalReserveMs / deadline guard /
   backstop）+ 检索次数（searchBudget）+ 重复调用熔断（LoopGuard）共同保证有答案可交。

## 8) 装配关系

```
src/cli.ts ─→ createAgent()（core/agent）
                 ├─ Session.open() → .harness/sessions/<id>.jsonl
                 ├─ createCrawlerRegistry() → 12 工具（默认）
                 ├─ DeepSeekProvider
                 └─ new AgentLoop(...).run(目标)

src/bench.ts ─→ bench/run.ts::runBench()
                 ├─ createBenchRegistry() → 11 工具（无 render_page）
                 ├─ DeepSeekProvider（模型名候选回退，timeout 50s）
                 ├─ AgentLoop（bench 口径，见 §4）
                 ├─ buildBenchPrompt（systemPrompt；与交互共用主体，交互另加 INTERACTIVE_EXTRAS）
                 └─ 轨迹 / 结果块 / 产物 / 调试 dump
```

`buildBenchPrompt` 是交互与无头**共用的主体提示词**；`buildSystemPrompt` = `buildBenchPrompt`
+ `INTERACTIVE_EXTRAS`（文件 / 链接 / 图片的交付细节）。`bench/prompt.ts` 的工作流程规则
目前编号 1–27（多线索、枚举、图片硬流程、新闻截图题找原文字稿、文字参照点+画面剩余数合并、从图片生成搜索词、宁多勿漏等），提示词会随剩余时间与工具清单动态拼接。
