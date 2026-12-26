# Geass — agent-harness core（DeepSeek Harness 最小形态）

![Geass logo](assets/geass-logo.png)

对 DeepSeek Harness（`dsh`）核心运行机制的一份最小实现：把**模型 + 工具 + 会话 + 循环**跑到能真实完成联网检索任务，并支持命令行聊天、**持久爬取任务**（crawl_site / crawl-job）与**平台跑分**（Harness Bench 无头入口）。命令行里这个 agent 叫 **Geass**（英文名）。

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
  `url` / `depth` / `title` / `chars` / `excerpt` / `fetchedAt`；`fields` 可对页面 HTML 做正则抽字段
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
其余（`extract_links`、`enumerate_list`、`view_image`、`youtube`、`render_page`）调用 `load_tools` 列出后按需启用。
`load_tools` 不传参数 → 列出全部工具与用途；传 `names` → 启用，下一轮起可用。
每个请求的 `tools` 与系统提示词的工具清单都只含已启用的工具。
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
| **渐进式披露**：`load_tools` 按需启用进阶工具 | `src/core/agent-loop/index.ts` |
| fetch_page / read_file / write_file / list_dir（带工作区沙箱） | `src/core/tools/` |
| **Harness Bench 无头入口**：`--baseurl/--key/prompt`、`<hb_result>`、轨迹 jsonl、产物提交 | `src/bench.ts` + `src/core/bench/` |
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

### 双 key 设计（对话与联网分开）

- **对话模型**：`DEEPSEEK_API_KEY` + `DEEPSEEK_BASE_URL` + `DEEPSEEK_MODEL`
  - 默认走阿里云百炼 OpenAI 兼容端点 `https://dashscope.aliyuncs.com/compatible-mode/v1`，模型 `deepseek-v4.1-flash`（即 V4.1-Flash）
  - 换成 DeepSeek 官方：`BASE_URL=https://api.deepseek.com`、`MODEL=deepseek-flash`
- **联网工具**：`DEEPSEEK_TOOLS_API_KEY`（独立的 DeepSeek 官方 key）
  - 阿里云 key 调不了 DeepSeek 的 `/v1/tools/search` 和 `/v1/tools/fetch`，所以工具用单独的 key
  - 不填则回退用 `DEEPSEEK_API_KEY`（单 key 场景仍可用）
- `.env` 的值会覆盖同名环境变量，改完配置直接生效。
- 跑分模式下 `--baseurl/--key` 优先于 `.env`：平台的临时凭据只用于那一题，不会被本地配置顶掉。

## Harness Bench 跑分

平台地址由课程给出（例如 `https://bench.ainami.tech:3072`），同一份 Runner 可登录不同地址。
榜单按「准确率 → 总 Token（升序）→ 耗时（升序）」排序，先答对、再谈成本。

### 一、入口契约

Runner 每次启动一道题（独立临时目录，单题硬超时），固定传 6 个参数：

```powershell
dsh --baseurl "<模型地址>" --key "<临时凭据>" prompt "<完整提示词>"
```

- 模型请求发往 `<baseurl>/chat/completions`，凭据放在 `Authorization: Bearer`；
- 提示词是**一个**字符串，原样保留空格、引号、换行和附件链接；
- **提示词里含引号/换行、又要从 PowerShell 直接调用时**，用 `--prompt-file` 传文件，避免 shell 拆词：
  ```powershell
  dsh --baseurl "<模型地址>" --key "<临时凭据>" --prompt-file .\question.txt
  ```
  （`prompt` 与 `--prompt-file` 二选一；Runner 走 argv 直接传参，不受影响。）
- 程序在 stdout 输出一对 `<hb_result>` 标记，块内**只有一个** JSON 对象，然后以 0 退出：

```
<hb_result>
{
  "answer": "最终答案",
  "outputs": [{"path": "answer.txt", "content": "这个文件是什么"}],
  "trace": "C:\\Users\\...\\bench_trace.jsonl"
}
</hb_result>
```

`answer` 是字符串；`outputs` 是文件数组（没有就 `[]`），`content` 必须是非空简介；
`trace` 是本机轨迹文件的**绝对路径**，UTF-8、一行一个 JSON、`seq` 从 0 连续、
`turn` 从 1 开始（首轮前的系统提示用 0）、`time` 是 Unix 毫秒。日志随便打，只要在标记外或走 stderr。

### 二、新版平台的网络要求（3072 起）

平台会用临时代理检查 Agent 及其子进程的出站请求：**所有请求必须经过它注入的
`HTTP_PROXY`/`HTTPS_PROXY`（带认证）与临时 CA**，并且只允许平台下发的模型地址作为大模型来源；
检测到第三方大模型请求会终止本题、不交卷。搜索与网页抓取可以正常使用。

Node 的 `fetch` 默认不读代理环境变量，所以 `dsh.exe` 启动器会给子进程注入
`NODE_USE_ENV_PROXY=1`（实测有效），CA 由平台设置的 `NODE_EXTRA_CA_CERTS` 自动生效。
启动器日志会记录代理地址但**不带账号密码**。

跑分模式默认不读本地 `.env`：平台的临时凭据只用于那一题，本地 search/tavily key 不参与，
避免被误判为外部模型调用（确需本地后端时设 `DSH_BENCH_LOAD_ENV=1`）。

### 三、构建与自测（不需要账号、不花 token）

```powershell
npm run bench:build      # esbuild 打包 → dist/bench.mjs（冷启动几十毫秒）
npm run bench:exe        # csc 编译 → dsh.exe（原生转发 argv，避开 %* 改写）
npm run bench:selftest   # 假模型服务端到端验证：结果块 / 轨迹 / 产物 / 退出码
npm test                 # 单测（含 bench 协议层）
```

自测把 Runner 会校验的硬性规则全部覆盖一遍；任何一条不通过都会打印出来，便于在登录前先修。

### 四、跑分

下载对应平台的 Windows Runner（`harness-bench-windows-amd64.exe`），然后：

```powershell
.\harness-bench.exe login <平台地址>     # 输入私有 User ID（不回显）
.\harness-bench.exe list                # 看可提交的榜单与数据 ID
.\harness-bench.exe run --data-id <数据 ID> -- "<项目目录>\dsh.exe"
```

`--` 后面只接一个可执行文件；路径含空格时用双引号包住。中断后
`run --resume <run_id> -- "<Agent>"` 续跑，想从第一题重来加 `--rerun`。
新版 Runner 在首次领题前会先用一道图文题做**预检**（校验答案/轨迹/产物格式），
预检失败不会创建跑分记录，可以先放心试。

### 五、跑分经验（多轮实测得出，写进代码而不是临时打补丁）

这几条都是踩过坑之后固化的，v2/v3 换成随机题同样适用：

| 现象 | 结论 | 落点 |
|---|---|---|
| 知识全对却判错 | 判分看「关键信息对不对」，但**同义书名/别称/来源链接会被当成额外信息** | `prompt.ts` 答案格式：不写别称、同义书名、链接 |
| 答对了又退化成「没找到」 | 「检索饱和」提示原为交互模式找链接设计，跑分里等于劝模型放弃 | `agent-loop` 的 `saturationNudge`（跑分关闭） |
| 模型主动弃题 | 终稿含「没找到/无法确定/不愿编造」一律不采纳 | `agent-loop` 的 `rejectGiveUp`（打回一轮，要求给最可能的值） |
| 财报数字查不到 | 业绩新闻稿与港交所公告转载的就是公告原文；PDF 要用文档抽取 | `fetch-page` 自动抽取 + 提示词给出检索词模板 |
| 只看摘要就作答 | 摘要常截断或带错口径，关键结论必须打开原文 | 提示词：关键结果必须 `fetch_page` |
| 学历/年龄这类人物属性查错 | 百度百科、问答只能当线索，须本人主页/访谈或两个独立来源 | 提示词：人物属性规则 |
| 逐题不知道错在哪 | 平台只报对错，过程必须自己留 | `DSH_BENCH_DEBUG=1` → `~/.dsh-bench-debug/` 存题目、答案、工具调用与轨迹 |

### 六、实现要点与取舍

| 关注点 | 做法 | 为什么 |
|---|---|---|
| 参数不丢 | `dsh.exe` 原生启动器，argv 逐字节转发 | 批处理 `%*` 会改写 `% & \|`，提示词带换行时更危险 |
| 别被硬超时杀掉 | 主循环内 `deadlineAt` + 截止前强制「不许用工具」的一轮收尾 | 进程被 kill 就一条轨迹都交不上，等于 0 分 |
| 每轮都知情 | 系统提示词动态写入剩余秒数与已用检索次数 | 模型会无意识地把时间烧在「再搜一次」上 |
| 答案能比对 | 首行就是结论，最多两句补充；自动剥掉「答案：」、思考块、代码围栏 | `accuracy@1` 只看答案本身 |
| 少花 token | 渐进式披露（初始核心 6 工具 + `load_tools`）、检索结果按 1200 字截断、历史只保留 16 条 | 同分比 `total_tokens` |
| 少花时间 | Bing 优先走 RSS（一次请求拿结构化结果）、单后端 12 秒超时 | 同分比 `duration_ms` |
| 不靠单一检索源 | `fusion` 同时跑 bing / deepseek / tavily，去重合并 | 单源被限流时有兜底 |
| 轨迹必须合法 | 事件流 → 轨迹是一次显式投影，写盘前自检 seq/turn/time | 轨迹不合法该题直接判 `output_error` |
| 不污染工作目录 | 会话落在系统临时目录，产物只收本次新增文件 | 题目目录里的旧文件不该被当成产物 |

可选环境变量：`DSH_BENCH_MODEL`（覆盖模型名）、`DSH_BENCH_TASK_TIMEOUT_MS`（默认 180000）、
`DSH_NODE`（指定 node 路径）。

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
    tools/                   工具注册 + web_search / image_search / web_fetch / fetch_page / crawl_site / crawl_status / 文件工具
    scope/                   工作区路径沙箱
    system-prompt/           运行期系统提示词
    agent-loop/              主循环（核心）
    agent/                   门面
    bench/                   跑分协议层：参数、轨迹、结果块、产物、提示词、编排
  cli.ts                     命令行入口（聊天 / 单次任务）
  crawl-cli.ts               独立爬取任务入口（npm run crawl -- job.json）
  bench.ts                   跑分无头入口（dsh）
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
- **两种模式共用同一份主体提示词**（`buildBenchPrompt`）：工作流程、取证规则、交付格式都同源；交互入口只追加「交互模式补充」（文件 / 链接 / 图片的交付细节），并默认开 `deliverables`、关掉答题闸门（`toolFreeGuard` / `rejectGiveUp`，跑分在 `bench/run.ts` 里显式打开）。
- **预算**：默认 24 轮 / 100k 输入 token / 24 次检索（`CRAWLER_PROFILE`，交互与跑分共用）。可用 `KUN_MAX_TURNS`、`KUN_MAX_INPUT_TOKENS`、`KUN_SEARCH_BUDGET`、`KUN_KEEP_RECENT`、`KUN_FOLD_CHARS`、`KUN_TIMEOUT_MS`、`KUN_TOOL_TIMEOUT_MS` 覆盖，无需改代码。
- **思考只给要点**：推理模型对简单问题也会写一长段自我检查，所以 `foldThought()` 只展示前 3 句 + 最后 1 句；`KUN_HIDE_THOUGHT=1` 可完全关掉思考块。完整推理仍留在会话事件流里，可回查。

## 安全

`.env` 已加入 `.gitignore`，API Key 不会进仓库。提交前请确认 `git status` 里没有 `.env`。
跑分时平台给的临时凭据只存在于进程内存与请求头里：日志、stdout、答案都会先脱敏，
不会落到 `bench_trace.jsonl`。