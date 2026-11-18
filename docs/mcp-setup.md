# MCP 接入说明（本机实测）

## 现状

- 外壳 `apps/shell/src/mcp-client.js`：最小 stdio MCP 客户端（spawn → initialize → tools/list），
  读 YAML `mcp_servers:` 段 + `data/mcp-extra.json` 合并生效。
- 内核 `kernel/nova_kernel/core/mcp_client.py`：stdio / SSE 双传输，把 MCP 工具包成 `Tool`
  注册进工具表（重启内核后我才能在会话里直接调用）。
- HTTP：`GET /api/mcp`、`POST /api/mcp/probe`、`POST /api/mcp/call`、启停、scaffold。

## ⚠️ 最大的坑：npx 的 Node 版本

系统自带的 `npx` 走 **Node 18**（`/usr/bin/npx` → node v18.19.1），而官方 MCP 服务器要求：

| 包 | engines |
|---|---|
| `@modelcontextprotocol/server-filesystem@2.4.0` | `node >=24` |
| `@modelcontextprotocol/node@2.1.2` | `node >=20` |

直接写 `"command": "npx"` 会得到 `EBADENGINE` 并 `exit code=1`，probe 报「进程退出 code=1」。

**解法**：在 `data/mcp-extra.json` 里写死 nvm v22 的 npx 绝对路径：

```json
{
  "name": "filesystem-docs",
  "command": "/home/ubuntu/.nvm/versions/node/v22.23.2/bin/npx",
  "args": ["-y", "@modelcontextprotocol/server-filesystem", "/home/ubuntu/nova/docs"]
}
```

## 已验证可用的配置（本机）

```json
[
  {
    "name": "filesystem-docs",
    "command": "/home/ubuntu/.nvm/versions/node/v22.23.2/bin/npx",
    "args": ["-y", "@modelcontextprotocol/server-filesystem", "/home/ubuntu/nova/docs"]
  },
  {
    "name": "brave-search",
    "command": "/home/ubuntu/.nvm/versions/node/v22.23.2/bin/npx",
    "args": ["-y", "@modelcontextprotocol/server-brave-search"],
    "env": { "BRAVE_API_KEY": "<你的 key>" }
  }
]
```

`POST /api/mcp/probe {"name":"filesystem-docs"}` 实测结果：

```
configured 2 · connected 1 · tools 14
read_file, read_text_file, read_media_file, read_multiple_files,
write_file, edit_file, create_directory, list_directory,
list_directory_with_sizes, directory_tree, move_file, search_files …
```

`brave-search` 未配 key 时报：`Error: BRAVE_API_KEY environment variable is required`。

## 安全约定

- `data/mcp-extra.json` 在 `.gitignore`（`data/`）里，key 不会进仓库。
- filesystem 只挂 `docs/`，**不挂仓库根**——否则 MCP 工具能读到 `data/channels/weixin.json`、
  `.nova/credentials.json` 这些凭据。
- 装第三方 MCP 前先看它有没有写权限工具；社区逆向实现（如绿联 NAS 那几个）跟固件升级即废。
