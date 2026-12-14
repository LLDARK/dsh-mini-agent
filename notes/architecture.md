# Geass / agent-harness-core 架构说明

> 依据：仓库根目录 `README.md`、`package.json`，以及 `src/core/` 下的实际源码
> （`agent-loop/index.ts`、`tools/`、`session/`、`agent/index.ts`、`types.ts`）。

## 1) 项目定位

Geass 是 **DeepSeek Harness（`dsh`）核心运行机制的最小实现**（`package.json` 里包名
`agent-harness-core`，版本 0.1.0，private）。目标是把「模型 + 工具 + 会话 + 循环」
这四件事跑到能真实完成联网检索任务的程度，而不是做一个通用产品框架。

具体提供两个运行形态：

- **交互式命令行 agent**：`Geass` / `Geass "目标"` / `npm run demo`，进入终端聊天或跑单次任务，
  能联网搜索、抓网页、读写工作区文件。
- **平台跑分无头入口**：`src/bench.ts` → `dsh.exe`，遵循 Harness Bench 的固定 Argv 契约
  （`--baseurl --key prompt "<提示词>"`），在 stdout 输出 `<hb_result>` 结果块（answer / outputs / trace），
  并配套轨迹 jsonl、产物收集、预检与自测。

一句话：**它是一个可被外部评测体系直接调用的 agent 运行时内核**，附带一套为「答对且省 token / 省时间」
打磨过的提示词与循环策略。

## 2) 技术栈

| 层面 | 选型 |
|---|---|
| 语言 / 运行时 | TypeScript 5.7（`"type": "module"`，纯 ESM），Node.js ≥ 22 类型（`@types/node` ^22） |
| 开发期执行 | `tsx` 4.19 直接跑 `.ts`（`demo` / `crawl` / `test` / `bench:dev` 都是 `tsx`） |
| 类型检查 | `tsc --noEmit`（`npm run typecheck`）+ `tsconfig.json` |
| 测试 | Node 内置 test runner：`tsx --test tests/*.test.ts` |
| 打包 / 交付 | `scripts/build-bench.mjs`（esbuild 打包 → `dist/bench.mjs`）；`scripts/build-launcher.ps1` + `tools/DshLauncher.cs`（csc 编译原生启动器 → `dsh.exe`） |
| 模型接入 | OpenAI 兼容的 `chat/completions`，抽象为 `LlmProvider` 接口；默认阿里云百炼端点（`dashscope.aliyuncs.com/compatible-mode/v1`），模型 `deepseek-v4.1-flash`；也支持切到 DeepSeek 官方端点。测试用 `ScriptedProvider` 假模型 |
| 联网工具 | `web_search` 多后端（bing / deepseek / tavily / fusion）、`image_search`（图片 / GIF 直链）、`web_fetch`（DeepSeek 官方 Fetch API）、`fetch_page`（内置抓取器，无需 key，带 PDF 文档抽取） |
| 持久化 | 只追加的 JSONL 事件流，落在 `.harness/sessions/<id>.jsonl`（用 `appendFileSync` 同步写，崩溃可回放） |
| 配置 | `.env` 加载器（`core/env.ts`），env 变量覆盖同名配置；环境变量前缀保留历史兼容的 `KUN_` 与 `DSH_` |
| 依赖规模 | 运行时零依赖（devDependencies 仅 typescript / tsx / @types/node），打包产物冷启动几十毫秒 |

设计上刻意**不引入框架**：循环、会话、工具协议都是自己的一百来行，换 provider 或换搜索引擎只改对应文件。

## 3) 七个工具各自的作用

工具集合由 `createDefaultRegistry()`（`src/core/tools/index.ts`）一次装配，
按注册顺序共 7 个：

### 3.1 `web_search` — 联网搜索（多后端）
- 把不同搜索服务抽象成统一接口，返回归一化结果 + 来源标记。
- 后端可选 `bing`（无 key，优先 RSS，失败退回结果页抓取）、`deepseek`（官方 Search API）、
  `tavily`、`fusion`（默认：`Promise.allSettled` 并发所有可用后端，按 URL 归一化去重合并，
  单后端单独超时，个别失败不影响整体）。
- 选择方式：环境变量 `SEARCH_BACKEND` 或模型调用时传 `backend` 参数覆盖。
- 是「查事实、找资料」的主力工具。

### 3.2 `image_search` — 图片 / GIF 动图直链搜索
- 专门解决「用户要表情包、GIF、图片链接、原图」这类需求，而不是让模型拿文字搜索结果凑。
- 中文长尾词优先走百度图片，不可用时回退 Bing；输出可直接打开的图片直链。
- 在 `agent-loop` 里有**单独的硬上限**（`TOOL_BUDGET_CAP.image_search = 8`，比其它检索工具更早停）：
  搜不到就是搜不到，反复换词只会把几十秒拖成几分钟。

### 3.3 `web_fetch` — 官方 Fetch 抓取
- 调 DeepSeek 官方 Fetch API，把指定 URL 转成 Markdown 正文。
- 依赖 `DEEPSEEK_TOOLS_API_KEY`（阿里云 key 调不了 `/v1/tools/*`，所以联网工具用独立 key，
  不填则回退 `DEEPSEEK_API_KEY`）。
- 适合读 web_search 找到的具体页面、提取文章原文。

### 3.4 `fetch_page` — 自带抓取器（正文 + 图片直链）
- 不依赖任何 key，自己抓 HTML，抽出标题、正文，并返回页面里的图片直链（og:image / img，最多 12 条）。
- PDF 和被反爬拦截的页面会自动改走文档抽取——这是「财报 / 公告原文」场景的关键能力。
- 也是「找原图」链路的关键一环：定位到原始发布页后从这里取真实图片直链。

### 3.5 `write_file` — 写工作区文件
- 把文本写入工作区内的文件，自动创建父目录。
- 返回值里同时给相对路径、绝对路径和 `file://` 链接，方便模型在回答里直接给出可点开的地址。
- 路径必须过 `core/scope` 沙箱校验，越界直接失败。

### 3.6 `read_file` — 读工作区文件
- 读取工作区内文本文件，返回前 `max_chars` 个字符（默认 4000），超出部分标注「已截断」。
- 同样受 `scope` 沙箱约束。

### 3.7 `list_dir` — 列目录
- 列出工作区内某个目录的**直接子项**，用于探查项目结构、确认文件是否存在。

> 补充两点与工具相关的机制：
> - `ToolRegistry`（`tools/registry.ts`）是所有工具的唯一执行入口：统一做 JSON 解析、必填参数校验、
>   超时/取消包裹、异常兜底。工具抛异常只变成一条 `ok:false` 的结果，不会掀翻主循环。
> - 文件三件套（read/write/list）共享 `core/scope` 的工作区沙箱；四个联网工具共享检索预算。

## 4) 核心循环的数据流

循环在 `src/core/agent-loop/index.ts` 的 `AgentLoop.run(goal)` 里，
关键原则：**循环自身不保存对话状态，所有状态都在 `Session` 的事件流里**，所以随时能中断、重放、分叉。

### 4.1 单轮流水线

```
run(goal) 开始
  ├─ session.append({type:"session.start"})   // 首次运行才写；记 goal / model / workspace
  ├─ session.append({type:"user.message"})    // goal 文本 +（可选）图片
  ├─ guard.reset() / searchesUsed = 0         // 死循环判定与检索计数按「本次目标」重置
  │
  └─ for turn in 1..maxTurns (默认 40)
       │
       ├─[0] 预算闸门
       │    · signal.aborted → 收尾为 cancelled
       │    · outOfTime()（deadlineAt - finalReserveMs）→ finalTurn() 强制一轮「不许用工具」的收尾
       │
       ├─[1] repairIfNeeded()
       │    // 上次中断若留下「有 tool_call 无 tool_result」的悬空调用，用 repair.ts 补占位
       │
       ├─[2] prepare(goal)  ← session/preparation.ts
       │    读事件流 → projectEvents() 投影成 ChatMessage[] → 按 maxInputTokens 压缩
       │    → 只保留最近 keepRecentMessages 条 → 折叠加总 foldToolResultChars 的工具结果
       │    再用 buildSystemPrompt() 动态拼系统提示词（工具清单 / 轮数 / 模型 / 已用检索次数 / 剩余时间）
       │    产物：{ messages, estimatedTokens }
       │
       ├─[3] provider.chat({ messages, tools: registry.schemas() }, signal)
       │    // 只把 schema 给模型；模型返回 text + toolCalls + 可选 reasoning
       │
       ├─[4] session.append({type:"assistant.message", text, toolCalls})
       │    // 思考块单独打日志（foldThought 只展示要点）；记 turnStartIndex
       │
       ├─[5] 分支 A：reply.toolCalls.length === 0（模型想收尾）
       │    ├─ rejectGiveUp 启用且是「没找到/无法确定」→ 打回一轮（turn -= 1），要求给最可能的值
       │    ├─ deliverables 校验缺文件/链接/图片 → 补一条提示，再给一轮（只补一次）
       │    └─ 否则 session.append({type:"turn.end", reason:"completed"}) → return RunResult
       │
       └─[6] 分支 B：有工具调用 → 逐个 for call of reply.toolCalls
            ├─ 已中断 → appendCancelledCall()（仍要补 result，不留孤儿）
            ├─ 检索类工具超预算（searchBudget 默认 20；image_search 上限 8）
            │    → 不执行，直接回灌一条「[预算] 该收尾了」的 tool.result
            ├─ 否则 executeTool(call)：
            │    registry.execute(name, argsJson, ctx)
            │      → JSON 解析 → 必填校验 → runWithTimeout（默认 20s，可被 Tool.timeoutMs 覆盖）
            │      → 异常收敛为 { ok:false, content:"工具执行失败：…" }
            │    成功后 session.append({type:"tool.result", callId, name, ok, content})
            │    // write_file 成功的路径会被收进 files，供 CLI 兜底输出 file:// 链接
            ├─ 统计：counts[name]++ / toolCalls++ / 检索类再计 searchesUsed、collectNewUrls()
            │
            ├─ closePendingCalls()  // 不变式：本轮每条 tool_call 必须有对应 result，缺的补占位
            ├─ signal.aborted → cancelled 收尾
            └─ saturationNudge 启用且连续 2 轮检索无新链接
                 → 插一条 user 提示「已挖到底，立刻用已有结果回答」（跑分模式关闭）
       │
       └─ 回到 [0] 进入下一轮
```

### 4.2 出口与停机条件

| 出口 | 触发 | 产物 |
|---|---|---|
| `completed` | 模型不再发起工具调用（且交付物/放弃性答复检查通过） | `turn.end{reason:"completed"}` + `RunResult{files, links}` |
| `max-turns` | 跑满 maxTurns；若最后一轮模型没留下任何文字，补一次 `finalTurn()` 强制作答 | `turn.end{reason:"max-turns"}` |
| 时间耗尽 | `outOfTime()` 在轮次开始前命中 | 直接 `finalTurn()` 收尾后按 completed 返回 |
| `error` | 模型调用抛异常（网络/代理/证书抖动）：先 `closePendingCalls("error")` 补齐悬空调用，**再**要一轮「只用已有信息作答」 | 有兜底答案则 completed，否则 error |
| `cancelled` | 用户 `AbortSignal` | 逐条补齐未执行的 call，`turn.end{reason:"cancelled"}` |

`RunResult` 固定为 `{ text, turns, toolCalls, reason, files, links }`；
其中 `files` 是本次真正落盘的文件（带 `file://` URL），`links` 是「用户要链接但回答里一个地址都没有」时的兜底搜索入口。

### 4.3 数据流的三条不变式

1. **事件是事实，消息是视图**：`Session` 只追加；`projectEvents()` 负责投影；压缩、分叉、UI、跑分轨迹
   都读同一份事件。因此 `prepare()` 每轮都从事件重新算上下文，而不是维护一份可变的对话数组。
2. **配对不可破**：`assistant.tool_calls` 与 `tool.tool_call_id` 必须成对。任何异常/取消/超预算路径
   都必须补一条 result（`repair.ts` + `closePendingCalls()` 兜底），否则严格提供商直接 400。
3. **双层预算兜底**：轮数（maxTurns）+ 墙钟（deadlineAt / finalReserveMs）+ 检索次数（searchBudget）
   + 重复调用熔断（`LoopGuard`，同参第 3 次才算打转）共同保证「一定会交出一个答案」，而不是被 kill 成 0 分。

### 4.4 装配关系

```
src/cli.ts ─┐
            ├─→ createAgent()  (core/agent/index.ts 门面)
src/bench.ts┘        ├─ Session.open()            → .harness/sessions/<id>.jsonl
                     ├─ createDefaultRegistry()  → 7 个工具
                     ├─ createProvider()         → DeepSeekProvider | ScriptedProvider
                     └─ new AgentLoop(...).run()  → 上面那条流水线
```

门面把「会话 + 工具 + 模型 + 循环」装成一个对象，外部只需要 `createAgent(...).run(目标)`；
`bench/` 目录是在同一条流水线上再加一层协议投影（参数解析 `args.ts`、提示词 `prompt.ts`、
轨迹 `trace.ts`、结果块 `results.ts`、产物 `outputs.ts`、附件 `attachments.ts`、编排 `run.ts`、调试 `debug.ts`）。