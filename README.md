# Geass — agent-harness core（DeepSeek Harness 最小形态）

![Geass logo](assets/geass-logo.png)

对 DeepSeek Harness（`dsh`）核心运行机制的一份最小实现：把**模型 + 工具 + 会话 + 循环**跑到能真实完成联网检索任务，并支持命令行聊天与**持久爬取任务**（crawl_site / crawl-job）。命令行里这个 agent 叫 **Geass**（英文名）。

## 用 Geass 启动

配置好后，任意目录敲 `Geass` 即可：

```powershell
Geass                          # 进入交互聊天，输入 exit 退出
Geass "搜索 DeepSeek 文档并总结"   # 直接跑一个目标
Geass --task "..."             # 显式写法（等价）
Geass --help                   # 帮助
```

`Geass.cmd` 是启动器：自动查找 Node（`DSH_NODE` → PATH → 常见安装位置）、进入项目目录、调用 `tsx src/cli.ts`。把 PATH 里的 `Geass.cmd` 指向它可以全局使用。环境变量前缀仍保留 `KUN_`（历史兼容），只影响配置名，不影响命令名。

## 爬虫能力（持久爬取任务）

Geass 的默认口径是一个**调研 + 爬取 agent**：单页深读用 `fetch_page`，批量抓取用 `crawl_site`。

### crawl_site —— 带任务状态的站点爬取

- BFS 队列：`max_pages`（默认 10，上限 100）、`max_depth`（默认 2）
- 范围：默认只跟种子同域，可用 `allow_hosts` 放宽
- 遵守 robots.txt（`*` 通配、最长匹配、Allow 优先）
- 同域限速：`rate_limit_ms`（默认 800ms），并发下也保证最小间隔
- 并发：`concurrency`（默认 1，上限 4）
- 结果：JSONL 追加落盘到 `output`（默认 `crawl/<host>.jsonl`），一行一页：
  `url` / `depth` / `title` / `chars` / `excerpt` / `fetchedAt` / `markdownFile`；
  **每页完整 Markdown 全文**另存 `<output>.pages/*.md`；`fields` 支持正则 `pattern` 或简单 CSS 选择器 `selector`/`attr`（tag/#id/.class/[attr]）；`jsonld: true` 把页面 JSON-LD 放进记录 `jsonLd`；`cookies: true` 同一次运行保留 cookie；`headers` 可加自定义请求头
- `render: true`：用真实浏览器（本机 Edge/Chrome 无头，复用 `DSH_BROWSER_PROFILE`）渲染后再取 DOM，
  JS 渲染的站点用；`wait_ms` 控制 JS 等待（默认 6000，1s–20s）
- 礼貌与健壮：robots.txt 的 `Crawl-delay` 也生效（与 `rate_limit_ms` 取大者）；
  robots 5xx/429/网络错误 → 保守视为禁止；429/5xx 指数退避重试（`max_retries` 默认 2，`retry_base_ms` 默认 500）
- 范围发现：`include` / `exclude`（URL 正则）；`sitemap: true` 从 `/sitemap.xml`（含 robots 的 `Sitemap:` 行、sitemap index）发现 URL
- 缓存与去重：refresh 时带 `ETag` / `Last-Modified`（304 未变更不重写）；
  同内容哈希的页面只写一次（记录含 `contentHash`）；**refresh 时内容哈希变了** → 再追加一条记录并标 `changed: true`（同 URL 取最新一条）
- 检查点：同路径 `.state.json`（visited / pending / depths / 计数）→ 再次调用同参数**从断点续爬**；
  `refresh: true` 重查已访问页找新增链接（增量），按 URL 去重
- `crawl_status`：只读检查点查看进度（已抓 / 跳过 / 失败 / 队列剩余）

```json
{ "seed": "https://example.com/news/", "max_pages": 20, "max_depth": 2,
  "match": "招聘", "output": "crawl/news.jsonl",
  "fields": { "date": { "pattern": "<span class=\\"date\\">([^<]+)</span>" } } }
```

### crawl-job —— 独立入口（不经过对话 / 不调模型）

```powershell
npm run crawl -- job.json              # 开始 / 续爬
npm run crawl -- job.json --status     # 只看进度
npm run crawl -- job.json --refresh    # 增量：重查已访问页找新增链接
npm run crawl -- job.json --every 60   # 每 60 秒一轮（refresh + 续爬），Ctrl+C 停
```

### 渐进式披露（load_tools）

工具分两层：默认只暴露核心工具（`web_search`、`fetch_page`、`crawl_site`、`crawl_status`、`read_file`、`write_file`）；
其余（`extract_links`、`enumerate_list`、`view_image`、`ocr`、`youtube`、`render_page`）调用 `load_tools` 列出后按需启用。
`load_tools` 不传参数 → 列出全部工具与用途；传 `names` → 启用，下一轮起可用。
每个请求的 `tools` 与系统提示词的工具清单都只含已启用的工具。无头 `dsh` 模式例外：`progressiveTools:false`，11 个工具直接全量暴露，不走 `load_tools`。

## 回答质量闸门（收尾前的自动校验）

模型给出最终回答后，`agent-loop` 会按题面做一次质量检查；不合格就**打回一轮重答**（同一类检查每题最多一次）。只有命中才会多花一轮，正常作答不受影响。

- 零工具事实答案 / 「没找到、无法确定」→ 打回，要求先检索并给出最可能结论
- 一次页面都没打开 / 答案专名不在本次证据里 / 数据日期比题目旧 → 打回，要求核实
- 表格：NA 或空单元格占比 >15% → 要求补全；表头与题目要求的列名不一致、年份区间行数不足 → 要求重新出表
- 图片题：没用 `view_image` / `ocr` 看过 → 要求读图 → 写出图里的实体词 → `web_search` 核实
- 多线索、多条件题（编号条件清单、「满足以下条件」等）→ 要求逐条列条件并标 ✓/✗/? 核验
- 答案自带「推测 / 未核实 / 如果…那么…」→ 要求再查一次；枚举题清单少于 3 条 → 要求先列候选全集
- 「全量 / 表格」题没用过 `enumerate_list` / `crawl_site` → 要求用整列表 / 整站抓取
- 非表格题答案 ≥260 字 → 要求只给答案、删掉推理过程

无头模式（`dsh`）的时间预算由 `DSH_BENCH_TASK_TIMEOUT_MS`（毫秒）控制，默认 `180000`：
按 `deadlineAt − finalReserveMs` 判定 `outOfTime`（之后不再给工具，直接最终作答），`timeout − 4s` 硬中止。
在途的模型请求到 `outOfTime` 阈值会被 deadline guard 中断，随后用剩余时间做最后一次作答。

## 已实现的能力

| 能力 | 对应模块 |
|---|---|
| Agent 主循环：模型发起工具调用 → 执行 → 结果回灌 → 收尾 | `src/core/agent-loop/index.ts` |
| 只追加事件流（会话落盘、回放、压缩、分叉、修复悬空调用） | `src/core/session/` |
| 工具注册表：schema 生成、参数校验、异常兜底 | `src/core/tools/registry.ts` |
| **web_search**：多后端联网搜索（bing / so(360) / serper / tavily / deepseek / fusion；指定后端失败自动用其它后端兜底） | `src/core/tools/web-search.ts` |
| **image_search**：图片 / GIF 动图直链搜索（要表情包、动图链接时用） | `src/core/tools/image-search.ts` |
| **web_fetch**：DeepSeek 官方 Fetch API，抓取网页转 Markdown | `src/core/tools/web-fetch.ts` |
| **fetch_page**：自带抓取器（HTML → 正文 + 图片直链；`offset` 分段续读；页面主要图片自动附上给模型；PDF/文档抽取） | `src/core/tools/fetch-page.ts` |
| **crawl_site**：持久爬取任务（BFS / robots / 限速 / 并发 / 去重 / 检查点 / 续爬 / refresh 增量 / fields） | `src/core/tools/crawl-site.ts` |
| **crawl_status**：只读检查点，查看爬取进度 | `src/core/tools/crawl-site.ts` |
| **ocr**：本地 OCR（Tesseract）——图片 / 文字层 PDF / 扫描版 PDF（扫描页渲染后 OCR，最多 5 页） | src/core/tools/ocr.ts |
| **渐进式披露**：`load_tools` 按需启用进阶工具 | `src/core/agent-loop/index.ts` |
| fetch_page / read_file / write_file / list_dir（带工作区沙箱） | `src/core/tools/` |
| 插件式装配：`createAgent()` 门面替换 provider 即可换模型 | `src/core/agent/index.ts` |
| 命令行交互聊天（`npm run demo`，输入 `exit` 退出） | `src/cli.ts` |

### 多 search backend 融合

`web_search` 把不同搜索服务抽象成统一接口（归一化结果 + 来源标记），可切换单后端或融合：

| 后端 | 说明 | 需要的 key |
|---|---|---|
| `bing` | Bing 搜索，优先 RSS 输出（结构化、快），失败退回结果页抓取 | 无（免费兜底） |
| `deepseek` | DeepSeek 官方 Search API | `DEEPSEEK_TOOLS_API_KEY` |
| `serper` | Google Serper API | `SERPER_API_KEY` |
| `so` | 360 搜索（HTML 结果页） | 无（免费兜底） |
| `tavily` | Tavily Search API | `TAVILY_API_KEY` |
| `fusion` | 并发调用所有可用后端，按 URL 去重合并 | 自动跳过没 key 的后端 |

选择方式二选一：
- 环境变量：`SEARCH_BACKEND=fusion`（默认 fusion）
- 模型调用时传 `backend` 参数覆盖

融合实现要点：`Promise.allSettled` 并发、每个后端单独超时（避免被最慢的拖住）、按 URL 归一化去重、逐个后端记录成功/失败，单个后端失败不影响整体。

额度紧张时可用 SEARCH_FUSION_EXCLUDE=tavily（逗号分隔）把某个后端排除在 fusion 之外，例如只用 bing + so + serper。

### 双 key 设计（对话与联网分开）

- **对话模型**：`DEEPSEEK_API_KEY` + `DEEPSEEK_BASE_URL` + `DEEPSEEK_MODEL`
  - 默认走阿里云百炼 OpenAI 兼容端点 `https://dashscope.aliyuncs.com/compatible-mode/v1`，模型 `deepseek-v4.1-flash`（即 V4.1-Flash）
  - 换成 DeepSeek 官方：`BASE_URL=https://api.deepseek.com`、`MODEL=deepseek-flash`
- **联网工具**：`DEEPSEEK_TOOLS_API_KEY`（独立的 DeepSeek 官方 key）
  - 阿里云 key 调不了 DeepSeek 的 `/v1/tools/search` 和 `/v1/tools/fetch`，所以工具用单独的 key
  - 不填则回退用 `DEEPSEEK_API_KEY`（单 key 场景仍可用）
- `.env` 的值会覆盖同名环境变量，改完配置直接生效。

## 运行

```bash
export PATH=/usr/local/nodejs/bin:$PATH   # 本机 node 不在默认 PATH 时需要
npm install
cp .env.example .env                       # 填入自己的 DEEPSEEK_API_KEY
npm run typecheck                          # 类型检查
npm test                                   # 单测
npm run chat -- --task "搜索 DeepSeek 最新消息并总结"   # 单次对话任务
npm run demo                               # 交互式命令行聊天
npm run crawl -- job.json                  # 爬取任务（独立入口，不调模型）
```

演示时也可以直接：

```bash
npx tsx src/cli.ts --task "先用 web_search 搜索 X，再用 web_fetch 打开搜索结果的第一条链接，最后总结原文" --max-turns 40
```

## 目录结构

```
src/
  core/
    types.ts                 公共契约
    env.ts                   .env 加载器
    llm/                     DeepSeek 客户端（含模型名回退）+ 测试用脚本化模型
    session/                 事件流、投影、压缩、修复、分叉
    tools/                   工具注册 + web_search / image_search / web_fetch / fetch_page / crawl_site / crawl_status / ocr / 文件工具
    scope/                   工作区路径沙箱
    system-prompt/           运行期系统提示词
    agent-loop/              主循环（核心）
    agent/                   门面
    bench/                   无头协议层：参数、轨迹、结果块、产物、提示词、编排
  cli.ts                     命令行入口（聊天 / 单次任务）
  crawl-cli.ts               独立爬取任务入口（npm run crawl -- job.json）
  bench.ts                   无头运行入口（dsh）
tools/DshLauncher.cs         dsh.exe 的源码（原生参数转发）
scripts/                     打包、编译启动器、端到端自测、假模型服务
assets/                      Geass logo / 方形图标
tests/                       单测
```

## 设计取舍

- **事件是事实，消息是视图**：`Session` 只追加事件，`projectEvents()` 负责投影；压缩、分叉、UI、轨迹都读同一份事件。
- **配对不可破**：`assistant.tool_calls` 与 `tool.tool_call_id` 必须成对，中断留下的悬空调用由 `repair.ts` 补占位。
- **工具失败不掀桌**：`ToolRegistry.execute` 把异常收敛成 `ok:false` 的结果，模型能看到原因并改变策略。
- **联网工具与模型解耦**：Search/Fetch 以普通 Tool 实现，agent loop 不感知具体 API；换 provider 或换搜索引擎只改对应文件。
- **不信任模型自律**：同参重复调用由 `LoopGuard` 熔断（允许重试一次，第三次才算打转），轮数与时间双重兜底。
- **统一提示词口径**：交互入口与无头入口共用同一份主体提示词（`buildBenchPrompt`），交互入口只追加「交互模式补充」（文件 / 链接 / 图片的交付细节）。
- **预算**：默认 24 轮 / 100k 输入 token / 24 次检索（`CRAWLER_PROFILE`）。可用 `KUN_MAX_TURNS`、`KUN_MAX_INPUT_TOKENS`、`KUN_SEARCH_BUDGET`、`KUN_KEEP_RECENT`、`KUN_FOLD_CHARS`、`KUN_TIMEOUT_MS`、`KUN_TOOL_TIMEOUT_MS` 覆盖，无需改代码。
- **思考只给要点**：推理模型对简单问题也会写一长段自我检查，所以 `foldThought()` 只展示前 3 句 + 最后 1 句；`KUN_HIDE_THOUGHT=1` 可完全关掉思考块。完整推理仍留在会话事件流里，可回查。

## License

MIT — 见 [LICENSE](LICENSE)。

## 安全

`.env` 已加入 `.gitignore`，API Key 不会进仓库。提交前请确认 `git status` 里没有 `.env`。
外部调用给的临时凭据只存在于进程内存与请求头里：日志、stdout、结论都会先脱敏，不会写成明文文件。