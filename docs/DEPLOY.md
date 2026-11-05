# Nova 部署与数据安全

## 干净机器从零部署

前置：Node.js ≥ 18、Python 3.10+、Git。

```bash
git clone https://gitee.com/a804509721/nova.git && cd nova
# Windows
scripts\deploy.cmd
# Linux / macOS
bash scripts/deploy.sh
```

部署脚本做四件事：环境检查 → npm install → 内核 venv 安装（`npm run kernel:install`）→ 启动。

## 部署后验证清单（逐项过）

| # | 验证项 | 方法 | 预期 |
|---|--------|------|------|
| 1 | 服务起来 | 打开 `http://127.0.0.1:53888` | 页面加载，右上角「已连接」 |
| 2 | 鉴权生效 | `curl -s http://127.0.0.1:53888/api/models`（不带 token） | 401 |
| 3 | 模型可用 | 设置里「测试」任一模型 | 返回通 |
| 4 | agent 能干活 | 发一句「在 README.md 追加一行 hello」 | 收到 diff 消息 + 改动卡片 |
| 5 | 事件流入账 | 开 DevTools 看 `GET /api/events?limit=5` | 有 run.start / message / run.end |
| 6 | 工具重试可见 | （可选）让 agent 跑一个必失败命令 | 运行日志出现「自动重试 (n/3)」 |
| 7 | 改动采纳/回滚 | 改动卡片点「全部采纳」 | git log 出现提交；回滚则文件还原 |
| 8 | 断点续跑 | 长任务中途点 ⏹ 停止，再发「继续」 | agent 从中断处接着做，不从头来 |

## 数据备份 / 恢复

```bash
node scripts/backup-data.mjs          # 备份到 backups/，默认保留 10 份
node scripts/backup-data.mjs D:/nova-backups --keep 30
node scripts/restore-data.mjs         # 恢复最近一份（恢复前自动快照旧数据）
node scripts/restore-data.mjs backups/backup-2026-11-05T09-00-00
```

备份覆盖三块：

| 内容 | 位置 | 说明 |
|------|------|------|
| 运行数据 | `data/` | 会话、事件流、用量、审批授权、任务、项目 |
| 模型密钥 | `apps/shell/models.json` | **含 API key，只存本机，不进 Git** |
| 内核会话 | `~/.devagent/sessions.db` | 断点续跑的检查点都在这里 |

## 安全边界（部署到云上前必读）

- REST/WS 全部走 token 鉴权；`config.authToken` 每次首启自动生成。
- 文件读写有 path-guard：`~`、`..`、符号链接逃逸一律 403。
- 上公网时必须：改监听地址 + 反代加 HTTPS + 换强 token；不建议直接裸暴露 53888。
- `models.json` 含明文密钥：不要提交、不要放进 Web 可下载目录。
