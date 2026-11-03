# 知行 (Zhixing) — 自托管 AI 工作台 · 部署文档

知行是部署在你**自己服务器**上的手机端 AI 工作台:
手机上连任意模型(DeepSeek/MiniMax/Ollama),指挥 codex agent 真正干活(跑代码、动文件)。

## 一、要求

- 一台有公网 IP 的 Linux 服务器(Docker 已装更好)
- 模型 API key:DeepSeek(对话)、MiniMax(codex agent 干活用,必填)

## 二、一键部署

```bash
# 1. 拿到代码(含 Dockerfile + docker-compose.yml)
git clone <你的仓库> zhixing && cd zhixing

# 2. 配置模型 key
cp .env.example .env
vim .env   # 填入 DEEPSEEK_API_KEY / MINIMAX_API_KEY

# 3. 构建并启动
docker compose up -d --build

# 4. 完成
# 访问: http://<你的服务器IP>:53889
```

## 三、.env 配置说明

| 变量 | 必填 | 说明 |
|------|------|------|
| DEEPSEEK_API_KEY | 对话用 | DeepSeek 纯聊天 key |
| DEEPSEEK_BASE_URL | 否 | 默认 https://api.deepseek.com/v1 |
| MINIMAX_API_KEY | agent 用 | 驱动 codex 干活,必填 |
| ZHIXING_TOKEN | 否 | 访问令牌,留空自动随机生成 |

## 四、端口

- **53889**:知行 Web 入口(容器内 53888,映射避免冲突)
- 若宿主机 53888 空闲,可改 compose 端口为 `53888:53888` 直接访问 53888

## 五、数据持久化

- `zhixing-data`:会话/任务/通知 + 模型配置
- `zhixing-workspace`:codex agent 工作区
- 容器删了重建数据不丢

## 六、常用操作

```bash
# 查看日志
docker logs -f zhixing

# 重启
docker compose restart

# 停止
docker compose down

# 完全删除(含数据)
docker compose down -v
```

## 七、手机 App

用 Capacitor 打包的 Android App 指向服务器地址即可(server.url 设为
`http://<服务器IP>:53889`)。App 是界面壳,连回服务器中枢。

## 八、架构

```
手机 App (Capacitor) ──WebSocket──▶ 知行中枢(Node) ──▶ DeepSeek/MiniMax API
                                        │
                                        └──▶ codex CLI(agent,经 MiniMax 代理)
```

- 单容器:Node 中枢 + Codex CLI + MiniMax 代理
- 模型池:DeepSeek/MiniMax/Codex Agent/Ollama,设置页可配置
- 三视图 UI:会话列表 + 聊天 + 设置,深色精致风格