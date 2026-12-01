# 服务器晨报（每天 08:00 推送微信）

**交付**：2026-12-01 · 脚本 `scripts/morning-report.js` · 调度 crontab `0 8 * * *`

## 怎么跑
```
node scripts/morning-report.js --dry   # 只打印，验证采集
node scripts/morning-report.js         # 真推送（走 iLink bot sendmessage）
crontab -l | grep morning-report       # 确认调度在位
```

## 采集项
运行时长/负载、内存、根分区磁盘、nova 服务状态 + 外壳 pid/运行时长、公网
`https://nova.corepu.com` 状态码、容器状态、CPU top3、git 分支与未提交数、
`service.log` 末尾 4MB 的报错条数、24h 调用数与成本（`data/gateway-usage.jsonl`）、
`docs/goals.md` 多久没动。

## 设计取舍
- **独立脚本，不依赖外壳进程**：外壳挂了才更需要报。凭据只读 `data/channels/weixin.json`。
- 推送目标取 `weixin.json:user_id`，缺失时退回 `weixin-sessions.json` 的第一个 peer。
- 文案纯文本：微信不渲染 markdown（`weixin.js` 实测结论），`ctxToken` 可省略，主动推送不需要回调上下文。
- 每项采集独立 try，任一失败只写「取不到」，不整份跳过；公网探测 3s 超时。
- 异常项（服务非 active / 公网非 200 / 外壳未监听）会顶到标题并单列「要处理的」。

## 实测
- `--dry` 输出 14 行，含真实指标（负载 2.52、内存 77%、磁盘 67%、24h 100 次调用 ¥1.93）
- 真推送返回 `{"message_id":7533371409647274760}`（HTTP 200）
