# Nova vs hermes vs openclaw：能力面差距盘点

盘点日期：2026-11-18 · 对照源码：`/home/ubuntu/refs/hermes`（313MB）、`/home/ubuntu/refs/openclaw`（894MB）
口径：只数**代码里能指到的实体**（文件/路由/配置项），不数宣传语。

## 1. 计数对比

| 维度 | Nova | hermes | openclaw | 证据 |
|---|---|---|---|---|
| 聊天渠道 | **1**（微信） | **7**（cli/telegram/discord/whatsapp/slack/signal/qqbot） | **29** | 见下"渠道" |
| 前端视图 | **7**（会话/任务/文件/技能/MCP/应用/设置） | **20** 页 | 4 端客户端（android/ios/linux/macos） | `apps/shell/web/index.html:62-71`；`hermes/web/src/pages/`；`openclaw/apps/` |
| 后端 API | **58** 条 `/api/*` | — | — | `apps/shell/src/http-routes.js` |
| 工具模块 | **21**（会话内按需加载 15） | **313** 个文件（含 approval_* 细分） | src 下按域拆（media-generation / meeting-bot / canvas / …） | `kernel/nova_kernel/tools/`；`hermes/tools/` |
| 技能 | **6** 内置 | **14** 顶层 | custodian-skills | `kernel/nova_kernel/skills/builtin/`；`hermes/skills/` |
| 插件 | **4**（cron/longrun/proxies/tasks） | plugins/ 目录 | plugin-sdk + extensions/ | `apps/shell/plugins/` |
| 定时任务 | 有（插件） | 有（cron/） | 有 | — |
| MCP | 有（页面 + `kernel/.../mcp_client.py`） | 有（optional-mcps/） | 有（src/mcp） | — |
| 图像/视频/音乐生成 | **无**（只有看图：view_image/screenshot） | 未统计 | 有（image/video/music generation、media-understanding） | `openclaw/src/media-generation` |
| 语音/会议机器人 | **无** | plugins/google_meet | 有（realtime-transcription、meeting-bot） | — |
| 配对/多端 | **无** | 有（web/js pages/Pairing） | 有（src/pairing） | — |
| Webhook 入口 | **无** | 有（pages/Webhooks） | 有（hooks/） | — |
| 审计/决策流 | 数据有、**无界面** | 有（pages/Logs） | 有（src/audit、decisions） | `data/events.jsonl` |
| 多人格档案 | 单 SOUL.md | 有（Profiles / ProfileBuilder） | profiles | — |

### 渠道明细
- Nova：`apps/shell/src/channels/` 只有 `weixin.js`。
- hermes：`cli-config.yaml.example` 里 `cli/telegram/discord/whatsapp/slack/signal/qqbot`。
- openclaw：`src/channels/bundled-channel-ids.generated.ts` 共 29 个 id（a2a、discord、slack、telegram、whatsapp、signal、imessage、matrix、msteams、feishu、line、irc、twitch、nostr、sms、zalo…）。

## 2. 差距的真实分布

**不是"后端没能力"，是"后端有、界面没有"。** 58 条 API 里有一批从来没被前端调用过：

| 已有 API | 现状 | 缺什么 |
|---|---|---|
| `/api/usage/summary`、`/api/insights`、`/api/gateway/usage` | `web/js/api.js:89-90` 有封装，界面只调用过 1 次 | 用量/成本页（按天、按模型、按会话） |
| `/api/events` | 封装在 `api.js:91`，界面没入口 | 事件流/审计页（`data/events.jsonl` 已 2.1MB） |
| `/api/executors`、`/api/nodes` | nodes 被调 2 次 | 执行器健康页（谁在线、谁不可用、原因） |
| `/api/integrations`、`/api/gateway/config` | 塞在设置里的一小块 | 独立"渠道/集成"页 |
| `/api/checkpoints`、`/api/changes*` | 有接口 | 快照与改动审阅页（diff 预览/回滚） |
| `/api/templates`、`/api/commands` | 有接口 | 命令面板/模板库页 |

真正缺能力的只有：**多渠道、媒体生成、配对/多端、Webhook、多人格档案**。

## 3. 优先级（收益 ÷ 成本）

**P0 — 数据已在，只缺页面（各 0.5–1 天）**
1. 用量/成本页：`/api/usage/summary` + `/api/insights` + `/api/gateway/usage`
2. 事件/审计页：`/api/events`（已有 seq/at/type 字段，直接做时间轴 + 过滤）
3. 执行器/节点健康页：`/api/executors` + `/api/nodes`
4. 渠道/集成页：把设置里的渠道配置独立出来，加"测试连通"（`/api/gateway/test` 已有）

**P1 — 真缺能力（3–5 天/项）**
5. 第二个聊天渠道（telegram 最便宜：Bot API 单文件，复用 `weixin.js` 的 fakeWs 模式 + 在途台账）
6. 图像生成（接一个 image 模型，落 `/api/media/*`，会话里出图）
7. Webhook 入口（外部系统推消息进会话，`hooks/` 那套的最小版）

**P2 — 架构级**
8. 多人格档案（profiles：多份 SOUL/USER/模型组合，一键切换）
9. 配对/多端（手机端扫码接入）

## 4. 建议的单线

先做 **P0-1 + P0-2 合并成一个"用量 / 事件"页**：两条 API 都已实现、`events.jsonl` 与 usage 数据都在盘上，
前端加一个视图 + 两个渲染函数即可，当天可交付，且能直接回答"我这些天烧了多少 token、每轮慢在哪"。
