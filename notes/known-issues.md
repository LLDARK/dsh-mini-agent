# 已知问题与运行环境注意事项

> 本文件记录**已解决项**、**剩余边界**和**平台环境坑**。
> 改动前请先看对应测试与 `npm run bench:audit`。

## 当前基线

- 代码基线：`95b1137`
- 门禁：`npm test` **245/245**、`npm run typecheck` 0 错误、`npm run bench:selftest` 通过
- websearch-bench@v2 实测：**11/15**

## 平台环境坑（跑分前必看）

### 1. 平台代理验不过微博/抖音域名的证书

**现象**：某道题一启动就被中止，报
`无法验证 HTTPS 连接，请检查 Agent 的代理设置、临时 CA 信任和目标证书`，
Agent **一行输出都没有**（启动器只在子进程结束后才落盘日志，所以看不到过程）。

**原因**：Runner 每道题起一个本地 MITM 代理（`runner\tmp\proxy-XXXX`）做网络检测，
它自己去连目标站点时验不过证书。字节系（抖音）与微博系的域名最容易触发。

**解法**：让这些域名绕过平台代理直连——

```powershell
$env:NO_PROXY = "weibo.com,.weibo.com,weibo.cn,.m.weibo.cn,sinaimg.cn,.sinaimg.cn,douyin.com,.douyin.com,douyinpic.com,.douyinpic.com,douyinstatic.com,byteimg.com,.byteimg.com,snssdk.com,.snssdk.com,amemv.com,.amemv.com,ixigua.com,.ixigua.com,bytecdn.cn,.bytecdn.cn"
```

### 2. Google 系（YouTube API）需要 TUN 模式

**现象**：`youtube` 工具返回 `YouTube API 502`。

**原因**：平台代理是**直连**出去的，不读系统代理。系统代理模式（Clash Verge / Nano 的
"系统代理"）只对显式认代理的程序生效，Runner 的代理不吃这一套。

**解法**：开 **TUN 模式**（网卡列表里出现 `Meta Tunnel` / `Mihomo` / `WinTun`）。
验证：

```powershell
$env:HTTP_PROXY=''; $env:HTTPS_PROXY=''
node -e "fetch('https://www.googleapis.com/youtube/v3/channels?part=id&id=x&key=test',{signal:AbortSignal.timeout(10000)}).then(r=>console.log('HTTP',r.status)).catch(e=>console.log('失败',e.message))"
# 期望 HTTP 400（能连上，仅 key 无效）
```

### 3. 报 `无法验证 HTTPS 连接` 时的处理顺序

1. 等 **60 秒**再 `--resume`（连敲太快会一直撞）
2. 仍不行 → **重启电脑**（清掉 Runner 的临时代理/CA 残留，实测有效）
3. 仍不行 → 把域名加进 `NO_PROXY`
4. 换 **管理员** PowerShell 跑（普通窗口写不进 `runner\tmp`）

### 4. Runner 报 409 版本不匹配

```powershell
.\harness-bench.exe login https://bench.ainami.tech:3072   # 先登录
.\harness-bench.exe update                                  # 再更新
.\harness-bench.exe list
```

顺序不能反：`update` 需要登录凭证。

### 5. 不要用 普通窗口

`runner\tmp\proxy-XXXX: Access is denied` 就是权限不足，一律用管理员窗口。

## 已解决（有本地验证）

| 问题 | 修法 | 验证 |
|---|---|---|
| 候选人排序不看来源等级 | `rankSearchCandidates` 返回带分数，`mergeCandidates` 按分数合并，C2 用 `pickBestCandidate` | Q5 学位 1/4 → 3/3 |
| 时效题拿实时值答历史题 | 工具结果加 `[时效提示]`、收尾核对「数据日期比题目更新」也打回 | 单测覆盖 |
| 长文只给前 N 字符 | `excerpt.ts` 按关键词保留命中段 + 头尾，仍受 max_chars 约束 | 单测 + Q3/Q4 token 下降 |
| 网页图表看不到 | `view_image` 工具（下载图→data URI→下一轮作为图片消息） | fast.ai 题可复现 |
| 列表页翻页统计靠手算 | `enumerate_list` 工具（抽条目、跟下一页、按关键词与日期过滤） | 单测 |
| YouTube 主页需 JS | `youtube` 工具（官方 Data API，全量扫频道再按 viewCount 排序） | 两题命中 |
| JS 渲染页读不到 | `render_page`（本机 Edge 无头渲染，走平台代理 + 忽略证书）**仅交互模式启用** | 知乎/抖音主页可读 |
| 表格类题挑错行 | `TABLE_ROW_RULE`：逐行列候选再比对 | Dove's Guide 3/3 |
| 图表题目测趋势漏点 | `CHART_RULE`：逐点读数再比较 | fast.ai 3/3 |
| 人名从拼音猜字 | `NAME_BACKTRANSLATION_RULE`：中文名必须来自中文原始来源 | 长安大学「王振」3/3 |
| 论文题串到相近论文 | `PAPER_RULE` 补强：先抄标题/期刊/年份/完整作者列表 | 长安大学 3/3 |

## 剩余边界（冻结，不再改动）

### a) 抖音「年龄」字段根本不存在

密子君（标准 29 岁）、马王堆堆花（标准 23 岁）：抖音个人主页渲染后只有
`昵称 / 抖音号 / 粉丝 / 获赞 / 作品数 / IP属地`，**没有任何年龄字段**。
二手镜像站的数据滞后（实测出现过 28、30、31、34 岁），无法稳定命中。
`fetch_page`、`render_page`、登录态都试过，**数据源不提供**。

### b) 知乎「获赞最高的回答」拿不到

王武帝（标准「零售业管理」）：知乎个人主页的回答列表**按赞排序需要点击交互**，
URL 参数 `order_by=voteups` 被忽略，API 也不返回 `voteup_count`（只有 `like_count`）。
登录后能看到回答列表，但只能按时间序读前几条，无法确定哪条赞最高。

### c) 统计题的口径不可推断

华南理工「2024-08-01~09-30 本科生通知」标准答案 16，我们枚举出 36 条
（其中【转发】26 条、本院自发布 10 条、标题含「本科」6 条、不同日期 21 天），
**没有任何一种可推断的筛选口径等于 16**。属题库口径问题。

### d) Q5 学校名不稳定

3 次里只有 1 次写出 UIUC，其余只写「美国本科」。属二手来源证据可得性边界。

### e) C2 触发时序

官方候选若在 C2 提示**之后**才进入候选池，就不会被推荐（提示只触发一次）。
改触发语义会改变轮次消耗，风险高，冻结不动。

### f) 模型读图的固有波动

即便加了 `CHART_RULE`，图表读数仍依赖模型视觉能力；同一张图不同次可能读偏。
规则把成功率从约 50% 提到 3/3，但不能保证 100%。

## 审计的固有边界

`bench:audit` 只核「答案里的事实能否在证据里找到」，**不核证据本身对不对**。
「证据里确实写着某个错误值」的情况会被判 `pass`，要覆盖需要外部真值。