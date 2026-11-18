# Nova / hermes / openclaw 三方对照（认真版 v2）

盘点时间：2026-11-18 · 对照源码：`/home/ubuntu/refs/hermes`（313M）、`/home/ubuntu/refs/openclaw`（894M）、本仓（177M）
口径：**只数代码里能指到的实体**（文件数、路由、配置项、页面），不数宣传语。数字都是本机实测。

## 1. 规模与工程度

| 指标 | Nova | hermes | openclaw |
|---|---|---|---|
| 仓库体积 | 177M | 313M | **894M** |
| 核心模块 | 内核 30 个 py + 外壳 59 条 `/api/*` + 18 个前端视图 | agent/ **395 个 py**、tools/ **313 个 py** | src/ **~120 个子目录** |
| 测试 | **38 个 node + 30 个 py** | 71 py + 45 js 测试目录 | **12,620 个 `.test.ts`** |
| 技能 | 7（内置，索引注入 + 按需 load_skill） | 13 内置 + **139 个 optional-skills** | custodian-skills + skills/ |
| 插件 | 4（cron / longrun / proxies / tasks，全在仓内） | 19 plugins + plugin-catalog/ | **plugin-sdk/**（第三方可写） |
| 渠道 | **1**（微信） | 7（cli/telegram/discord/whatsapp/slack/signal/qqbot） | **29** |
| 客户端 | Web | Web + TUI（ui-tui / tui_gateway） | **4 端**（android/ios/linux/macos） |
| 桌面/系统集成 | 桌面控制技能（截图/UI 操作） | — | Rust crates：node-host / **iroh P2P** |

## 2. 功能域矩阵

| 域 | Nova | hermes | openclaw | 我们的差距 |
|---|---|---|---|---|
| 多渠道 | 仅微信（iLink） | 7 | 29 | **核心差**：无 telegram/slack/discord/飞书/钉钉 |
| 移动/配对 | 无 | PairingPage | pairing/ + 4 端 | 无配对、无手机端 |
| 多人格档案 | 单 SOUL.md | Profiles + ProfileBuilder | profiles/ | 无 profile 切换 |
| 媒体生成 | 图像（pollinations 兜底） | — | 图像/视频/音乐 + media-understanding | 无视频/音乐/语音理解 |
| 语音/会议 | TTS 接口 1 条 | plugins/google_meet | meeting-bot + realtime-transcription | 无会议机器人、无实时转写 |
| Webhook 入口 | ✅ `/api/hooks/<token>`（刚做） | WebhooksPage + 签名校验 | hooks/ | 有入站，**缺签名校验与 UI** |
| MCP | 客户端（stdio/SSE），已配 1 个 | 客户端 + optional-mcps/ | mcp/ | 能力齐，**生态少** |
| 定时/长跑 | ✅ cron + longrun 插件 | cron/ | cron/ | 相当 |
| 上下文治理 | 1 个压缩器 + 前缀缓存记账 + 大输出落盘 | **11 个 context_compressor 系列文件**（prune/summary/tail/prellm/retry…）+ 工具并发 8 | context-engine | **策略单一**：只有阈值折叠，没有摘要压缩 |
| 工具并发 | 串行 | `_MAX_TOOL_WORKERS = 8` | 并发 worker | **慢**：工具多时逐条等 |
| 审计/可观测 | 事件页 + 用量页（刚做） | Analytics/Logs/System | audit/ + decisions/ + trajectory/ | 有数据，**缺决策轨迹与回放** |
| i18n | 无 | locales/（多语言） | locales | 无 |
| 画布/看板/流 | 无 | — | canvas/ boards/ flows/ | 无交互式产物 |
| 评测 | evals/（5 个任务 + run.js） | evals/ | qa/ + test/ | 有骨架，**任务量少** |
| 审批 | ✅ 审批 + 危险命令拦截 + 授权记忆 | approval_* 22 个文件 | security/ | 相当，粒度更细在对端 |
| 会话 | 分叉/回放（ws-replay）、多端隔离（刚修） | SessionsPage + 来源标记 | sessions/ transcripts | 有基础，缺"来源谱系" |

## 3. 我们真正缺的（按影响排序）

### P0 结构性的（不改就永远追不上）
1. **单渠道**。只有微信。hermes 7 个、openclaw 29 个。用户一旦离开微信，工作台就摸不到。
2. **无移动/配对**。手机上没有入口，只能开浏览器。
3. **无工具并发**。hermes 一批最多 8 线程；我们串行。工具耗时只占整轮 10%，所以影响有限——但**回合数**才是成本，并发能直接砍回合。
4. **缺第三方插件/技能生态**。我们的"插件"是仓内目录，别人写不了；hermes 有 plugin-catalog，openclaw 有 plugin-sdk。

### P1 能力缺口
5. **媒体只有图像**：无视频/音乐；**无 media-understanding**（不理解视频/音频输入）。
6. **无实时语音/会议**：不能进会、不能转写。
7. **无 i18n**：所有 UI 只有中文。
8. **Webhook 无签名校验**：现在靠路径里的随机 token，能防猜到但防不了重放。
9. **上下文只有"折叠"一种策略**：hermes 有按工具名摘要、滑动窗口、重要性保留、压缩后摘要等 22 个文件的组合拳。

### P2 体验/工程
10. **测试密度**：我们 68 个测试文件，openclaw 12,620 个 `.test.ts`、hermes 71 py + 45 目录。不是数量崇拜——是**回归防护能力**的差距。
11. **无决策轨迹**：openclaw 有 `decisions/`、`trajectory/`，能把"为什么这么做"回放；我们只有事件流。
12. **UI 信息架构**：18 个视图但导航是 4×3 图标阵列，页面多了就挤（hermes 20+ 页面靠侧栏分组 + 二级导航）。
13. **无画布/看板**：openclaw 能做交互式产物（boards/canvas），我们只能出 markdown。

## 4. 我们不缺、甚至更好的

诚实记一笔，免得清单看起来像自虐：

- **微信双向**：hermes/openclaw 都没有微信个人号通道（iLink），我们有，且做了在途台账、重启补偿、纯文本化、命中率回执。
- **前缀缓存治理**：把 `cached_tokens` 三种字段名打通、按"append-only + 大输出写入时落盘"设计，实测近 24h 命中 94–99%。开源两家都没有把这套做成可见指标。
- **单进程可复现**：一个 node + 一个 python，没有 docker/k8s 依赖，`start.js` 起。openclaw 894M + Rust crates + 4 端，部署成本高一个量级。
- **执行器可插拔**：nova-kernel / codex / hermes / dsh / node 都在 `models.json` 里统一路由，hermes 和 openclaw 都没有"多执行器并存"这层。

## 5. 建议的下一步（带验收口径）

| # | 事项 | 验收口径 | 成本 |
|---|---|---|---|
| 1 | 工具并发（一批最多 4–8 个） | 同一轮 5 个独立 `read_file` 的总耗时 < 串行的一半 | 2 天 |
| 2 | 上下文第二策略：按工具名摘要 | 20 万 token 场景下上下文降 ≥30%，且不破坏前缀缓存 | 2 天 |
| 3 | 第二个渠道（飞书自建应用） | 发一条 → 独立会话 → 回复送达；重启补偿生效 | 2 天 |
| 4 | 决策轨迹 | 每轮 dump：计划、工具链、关键决策点，可在事件页回放 | 1 天 |
| 5 | Webhook 签名校验 | HMAC-SHA256，错签名 401，重放窗口 5 分钟 | 0.5 天 |
| 6 | i18n 骨架 | 文案抽到 `locales/zh-CN.json`，UI 可切 en | 2 天 |

**先做哪个由陛下定。我的建议是 1 → 2 → 4**：前两个直接省钱和提速，4 让"为什么这么做"可追溯，是后续所有优化的前提。
