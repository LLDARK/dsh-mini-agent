# Geass — agent-harness core（DeepSeek Harness 最小形态）

![Geass logo](assets/geass-logo.png)

对 DeepSeek Harness（`dsh`）核心运行机制的一份最小实现：把**模型 + 工具 + 会话 + 循环**跑到能真实完成联网检索任务，并支持命令行聊天。命令行里这个 agent 叫 **Geass**（英文名）。

## 用 Geass 启动

配置好后，任意目录敲 `Geass` 即可：

```powershell
Geass                          # 进入交互聊天，输入 exit 退出
Geass "搜索 DeepSeek 文档并总结"   # 直接跑一个目标
Geass --task "..."             # 显式写法（等价）
Geass --help                   # 帮助
```

`Geass.cmd` 是启动器：设置 Node 路径、进入项目目录、调用 `tsx src/cli.ts`。把 PATH 里的 `Geass.cmd` 指向它可以全局使用。环境变量前缀仍保留 `KUN_`（历史兼容），只影响配置名，不影响命令名；旧的 `kun` 命令保留为兼容别名。

## 已实现的能力

| 能力 | 对应模块 |
|---|---|
| Agent 主循环：模型发起工具调用 → 执行 → 结果回灌 → 收尾 | `src/core/agent-loop/index.ts` |
| 只追加事件流（会话落盘、回放、压缩、分叉、修复悬空调用） | `src/core/session/` |
| 工具注册表：schema 生成、参数校验、异常兜底 | `src/core/tools/registry.ts` |
| **web_search**：多后端联网搜索（deepseek / bing / tavily / fusion） | `src/core/tools/web-search.ts` |
| **image_search**：图片 / GIF 动图直链搜索（要表情包、动图链接时用） | `src/core/tools/image-search.ts` |
| **web_fetch**：DeepSeek 官方 Fetch API，抓取网页转 Markdown | `src/core/tools/web-fetch.ts` |
| fetch_page / read_file / write_file / list_dir（带工作区沙箱） | `src/core/tools/` |
| 插件式装配：`createAgent()` 门面替换 provider 即可换模型 | `src/core/agent/index.ts` |
| 命令行交互聊天（`npm run demo`，输入 `exit` 退出） | `src/cli.ts` |

### 多 search backend 融合

`web_search` 把不同搜索服务抽象成统一接口（归一化结果 + 来源标记），可切换单后端或融合：

| 后端 | 说明 | 需要的 key |
|---|---|---|
| `deepseek` | DeepSeek 官方 Search API | `DEEPSEEK_TOOLS_API_KEY` |
| `bing` | Bing 结果页抓取 | 无（免费兜底） |
| `tavily` | Tavily Search API | `TAVILY_API_KEY` |
| `fusion` | 并发调用所有可用后端，按 URL 去重合并 | 自动跳过没 key 的后端 |

选择方式二选一：
- 环境变量：`SEARCH_BACKEND=fusion`（默认 fusion）
- 模型调用时传 `backend` 参数覆盖

融合实现要点：`Promise.allSettled` 并发、按 URL 归一化去重、逐个后端记录成功/失败，单个后端失败不影响整体。Fetch 统一走 DeepSeek 官方接口。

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
npm test                                   # 11 个单测
npm run crawl -- --task "搜索 DeepSeek 最新消息并总结"   # 单次任务
npm run demo                               # 交互式命令行聊天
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
    llm/                     DeepSeek 客户端 + 测试用脚本化模型
    session/                 事件流、投影、压缩、修复、分叉
    tools/                   工具注册 + web_search / image_search / web_fetch / 文件工具
    scope/                   工作区路径沙箱
    system-prompt/           运行期系统提示词
    agent-loop/              主循环（核心）
    agent/                   门面
  cli.ts                     命令行入口
assets/                      Geass logo / 方形图标
tests/                       41 个 node:test 单测
```

## 设计取舍

- **事件是事实，消息是视图**：`Session` 只追加事件，`projectEvents()` 负责投影；压缩、分叉、UI 都读同一份事件。
- **配对不可破**：`assistant.tool_calls` 与 `tool.tool_call_id` 必须成对，中断留下的悬空调用由 `repair.ts` 补占位。
- **工具失败不掀桌**：`ToolRegistry.execute` 把异常收敛成 `ok:false` 的结果，模型能看到原因并改变策略。
- **联网工具与模型解耦**：Search/Fetch 以普通 Tool 实现，agent loop 不感知具体 API；换 provider 或换搜索引擎只改对应文件。
- **不信任模型自律**：同参重复调用由 `LoopGuard` 熔断（允许重试一次，第三次才算打转），轮数由 `maxTurns` 兜底。
- **预算宁宽勿窄**：默认 40 轮 / 200k 输入 token / 20 次检索，因为「查一半被截断」比「请求贵一点」更伤体验。可用 `KUN_MAX_TURNS`、`KUN_MAX_INPUT_TOKENS`、`KUN_SEARCH_BUDGET`、`KUN_KEEP_RECENT`、`KUN_FOLD_CHARS`、`KUN_TIMEOUT_MS`、`KUN_TOOL_TIMEOUT_MS` 覆盖，无需改代码。
- **思考只给要点**：推理模型对简单问题也会写一长段自我检查，所以 `foldThought()` 只展示前 3 句 + 最后 1 句，其余折成一行提示；`KUN_HIDE_THOUGHT=1` 可完全关掉思考块。完整推理仍留在会话事件流里，可回查。

## 安全

`.env` 已加入 `.gitignore`，API Key 不会进仓库。提交前请确认 `git status` 里没有 `.env`。
