# GitHub MCP 安装

已验证可行（2026-11-19）：本地 stdio 方式启动成功，`initialize` 返回 `github-mcp-server`，
`tools/list` 拿到 **26 个工具**（`create_or_update_file` / `search_repositories` /
`get_file_contents` / `push_files` / `create_issue` …）。**只差你的 PAT**。

## 一条命令

```bash
cd /home/ubuntu/nova
./scripts/install-github-mcp.sh ghp_你的令牌          # 远端 HTTP（推荐，零安装）
./scripts/install-github-mcp.sh ghp_你的令牌 --stdio  # 本地 npx 包（离线可用）
./scripts/install-github-mcp.sh --remove             # 卸载
```

令牌写到 `data/.github-token`（0600），`data/mcp-extra.json` 也改成 0600；
`--stdio` 模式还会生成 `scripts/mcp-github-stdio.sh`（用 `cat` 读令牌，不把令牌写进 JSON 的命令行）。

装完**要重启**才会被内核加载：

```bash
TOK=$(tr '\0' '\n' < /proc/$(ss -lntp | grep ":${NOVA_SHELL_URL##*:}" | grep -o 'pid=[0-9]*' | head -1 | cut -d= -f2)/environ | grep '^NOVA_TOKEN=' | cut -d= -f2-)
curl -s -X POST -H "x-nova-token: $TOK" $NOVA_SHELL_URL/api/shell/restart
```

验证：MCP 页签出现 `github`；工具名形如 `mcp_github_search_repositories`。

## 两种模式怎么选

| | 远端 HTTP（默认） | 本地 stdio（`--stdio`） |
|---|---|---|
| 端点 | `https://api.githubcopilot.com/mcp/` | `npx -y @modelcontextprotocol/server-github` |
| 安装 | 零安装，只要网络 | 首次要下包（约 10s） |
| 维护状态 | 官方 | **npm 包已归档**（2025.4.8，作者标注 unmaintained） |
| 断网 | 不可用 | 可用 |

## 令牌给什么权限

建议 fine-grained PAT，只勾：

- Public repositories：`Contents: Read`、`Metadata: Read`（够读代码/搜索）
- 需要写 issue / PR 再加 `Issues: Read and write`、`Pull requests: Read and write`

不要用有 `admin` / `delete_repo` 的经典令牌。

## 已实测的两步（没有令牌也能验到这里）

```
$ /home/ubuntu/nova/scripts/mcp-github-stdio.sh   ← 占位令牌
stderr: GitHub MCP Server running on stdio
initialize → github-mcp-server
tools/list → 26 个工具
```

即：**管道、协议、包都没问题，唯一缺的是有效令牌**。
