# GitHub MCP 安装（已装好，2026-11-20）

**当前状态**：本机 Windows + 云端 Ubuntu 两端都已装好并真实调用验证通过。
用官方 Go 二进制 `github/github-mcp-server` **v2.2.0**（不是已归档的 npm 包，也不需要 Docker）。

- `initialize` 返回 `github-mcp-server v2.2.0`
- `tools/list` 拿到 **46 个工具**（`create_pull_request` / `search_repositories` /
  `get_file_contents` / `create_issue` / `push_files` …）
- 真实调用 `search_repositories` 成功返回私有仓库 `a804509721/nova`（两端均验证）

## 装在哪

| | 本机 Windows | 云端 Ubuntu |
|---|---|---|
| 二进制 | `data/mcp-servers/github-mcp-v2.2.0/github-mcp-server.exe`（30M） | `data/mcp-servers/github-mcp-v2.2.0/github-mcp-server`（29M） |
| 配置 | `data/mcp-extra.json` 里 `name=github` 项 | 同左 |
| 令牌 | 写在配置的 `env.GITHUB_PERSONAL_ACCESS_TOKEN` | 同左 |
| 文件权限 | `data/` 被 `.gitignore` 排除 | `mcp-extra.json` 为 0600（仅 ubuntu 可读） |

配置形如：

```json
{
  "name": "github",
  "command": "<二进制绝对路径>",
  "args": ["stdio"],
  "env": { "GITHUB_PERSONAL_ACCESS_TOKEN": "<PAT>" },
  "desc": "GitHub 官方 MCP v2.2.0",
  "source": "manual"
}
```

两端 MCP 注册表的合并逻辑：
`apps/shell/src/mcp-client.js`（外壳试连/试跑）和
`kernel/nova_kernel/config/settings.py`（内核工具表，通过 `NOVA_MCP_EXTRA_FILE` 注入）都读 `data/mcp-extra.json`。

## 装完要重启

改 `mcp-extra.json` 后需重启工作台，内核才会重新加载注册表：

```bash
curl -s -X POST -H "x-nova-token: $TOK" $NOVA_SHELL_URL/api/shell/restart
# 云端也可：sudo systemctl restart nova.service
```

重启后：MCP 页签出现 `github`，工具名形如 `mcp_github_search_repositories`。
MCP 工具注册为**按需层**（`active=False`），不常驻每轮 prompt，靠 `load_tools` 取 schema，不会挤爆上下文。

## 令牌权限（重要）

当前用的是 `~/.git-credentials` 里的 classic PAT（账号 `a804509721`），权限齐全（含 `repo`、`workflow`，
但也有 `admin:enterprise`、`delete:packages`）。**建议换成最小权限的 fine-grained PAT**：

- 只勾需要的仓库，`Contents: Read`（读代码/搜索），写 issue/PR 再加 `Issues`、`Pull requests` 的读写
- 换 token 后只需改两端 `mcp-extra.json` 里的 `env.GITHUB_PERSONAL_ACCESS_TOKEN` 并重启

## 历史方案（已被上面取代）

`scripts/install-github-mcp.sh` 是 11-19 写的旧脚本：默认远端 HTTP（`api.githubcopilot.com/mcp/`），
`--stdio` 用已归档的 `@modelcontextprotocol/server-github` npm 包（26 工具），令牌落 `data/.github-token`。
保留作备用（远端模式零安装、断网时本地 stdio 仍可用），但当前线上用的是 v2.2.0 二进制方案。
两个方案都往 `mcp-extra.json` 写 `name=github` 项，**不要同时装**，会互相覆盖。

## 排错

- `tool_call_id does not match` → 与 GitHub MCP 无关，是上下文压缩切断了工具调用配对，见 `context_compressor.py`
- 外壳 MCP 页签"试连"成功但"试跑"401 → 已修（`apps/shell/src/mcp-client.js` 的 spawn env 现在会合并注册表里的 `env`），旧版本会漏带 token
- `EBADENGINE` / node18 报错 → 老 npm 包方案才需要写死 nvm v22 的 npx 路径；v2.2.0 二进制无此问题
