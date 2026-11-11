# 上线前验证清单

## 这份清单解决什么

最近几个改动**只做了静态验证**，原因很具体：

| 改动 | 为什么没能真跑 |
|---|---|
| 执行器启动层（`agents/exec.js`）、hermes 重写、agent-node 重写 | 本机没装 hermes / codex；沙箱禁止管道式子进程 |
| 桌面工具（`screenshot` / `ui_action` 控件树） | 沙箱里 UI Automation 只返回无名 Pane（受限令牌降级） |
| 内核新工具（`checkpoint` / `rollback` / `remember`） | 本机没有内核依赖（pydantic/aiosqlite…） |
| `npm run ci` | 同样卡在子进程与缺依赖 |

静态验证能证明"参数形状对、失败路径对、纯函数对"，**不能证明"进程真的起来并吐出事件"**。
这份清单把「信我」换成「你跑一遍，十分钟」。

每条都写了：**怎么做 / 期望看到什么 / 不对时先看哪**。按顺序做，任一条红线就停，别往下滚。

---

## 0. 准备（5 分钟）

```bash
npm install
npm run kernel:install      # 建 kernel/.venv 并装内核依赖
```

可选：装上 `hermes` 与 `codex`（远程节点那节还需要第二台机器）。

---

## 1. 内核起得来，工具面完整（2 分钟）

```bash
# Windows
kernel\.venv\Scripts\python.exe -c "import sys;sys.path.insert(0,'kernel');from nova_kernel.core.acp_server import _build_tool_registry as b;r=b();print('active:',sorted(t.name() for t in r.list_active()));print('ondemand:',sorted(t.name() for t in r.list_inactive()))"
# macOS / Linux
kernel/.venv/bin/python -c "import sys;sys.path.insert(0,'kernel');from nova_kernel.core.acp_server import _build_tool_registry as b;r=b();print('active:',sorted(t.name() for t in r.list_active()));print('ondemand:',sorted(t.name() for t in r.list_inactive()))"
```

**期望**：`active` 10 个；`ondemand` 里能看到 `screenshot` / `ui_action` / `checkpoint` / `rollback` / `remember`。

**不对时**：`ImportError: aiosqlite` 之类 = venv 没装全，重跑 `kernel:install`；
`_build_tool_registry` 不存在 = 分支不对。

---

## 2. 快照与回滚（3 分钟）

在任意项目里跑一次 agent 任务（让它改一个文件），然后：

```powershell
# Windows PowerShell（macOS/Linux 用 ls / cat 等价替换）
Get-ChildItem <项目>\.nova\checkpoints\
Get-Content (Get-ChildItem <项目>\.nova\checkpoints\*\manifest.json)[0] -TotalCount 20
```

再在 Nova 里让它调 `rollback`：

- 第一次 `action=preview` → 期望**报告会改哪些文件，但文件没动**
- 再 `action=apply` → 期望内容回去、`preview` 里列的文件都被还原

**期望**：第一次改文件的 run 自动打了快照，且通知里有「改动前已创建快照 xxx」。

**不对时**：没有 `.nova/checkpoints` = 自动打点没触发（确认工具名是 `write_file` / `patch_file` / `terminal` / `git`）；
快照很大 = 仓库没被 `.gitignore` 的目录太多，看 `manifest.json` 的 `truncated`。

---

## 3. 桌面工具（2 分钟）

在 Nova 里发：

> 截一张全屏图给我看

**期望**：`.nova/screenshots/shot-*.png` 生成；你能看到模型描述画面内容（说明图真的注入了对话）。

再发：

> 列出当前所有窗口

**期望**：返回标题 + 坐标 + 宽高。

再发（可选，挑个无害窗口，比如记事本）：

> 在记事本里找到"文件"菜单按钮

**期望**：`find_controls` 返回带名字的控件。

**已知限制**：Electron / Chromium 应用（VS Code、微信桌面版、Discord…）默认不暴露控件树，
`find_controls` 会返回一堆无名 Pane，工具会带一行诊断让你退回截图 + 坐标——**这是预期行为，不是 bug**。

**不对时**：`找不到 PowerShell` = 环境问题；`UIA 只返回 Pane` = 同上限制；
截图是黑图 = 远程桌面/锁屏状态。

---

## 4. hermes 通道（5 分钟）

先手工确认 hermes 本身的契约：

```powershell
# Windows PowerShell
'用一句话回答：1+1' | Set-Content -Encoding UTF8 q.txt
hermes chat --query-file q.txt --format stream-json --quiet

# macOS / Linux
# printf '用一句话回答：1+1\n' > q.txt
# hermes chat --query-file q.txt --format stream-json --quiet
```

**期望**：一行一个 JSON，能看到 `{"type":"text"...}` 和末尾 `{"type":"result","exit_code":0...}`。

如果这一步就不对，说明 hermes 版本不支持 `--format stream-json` —— 那 Nova 侧也没法修，
需要升级 hermes 或退回 `-z`（但 `-z` 没有工具事件，等于放弃工具卡）。

然后在 Nova 里选 hermes agent 发一句话。

**期望**：正文流式出现；有工具调用时出现卡片（不是一行日志）；点停止能真停。

**不对时**：
- 「启动失败：ENOENT」= `HERMES_BIN` 不对，显式设成绝对路径
- 完全没有工具卡 = 事件没解析到，看内核 stderr 里有没有非 JSON 行
- 卡住不停 = 取消走 SIGTERM→1.5s SIGKILL，看进程是否残留

---

## 5. codex 通道（3 分钟）

在 Nova 里选 codex agent 发一句话。

**期望**：不再是 `spawn /bin/sh ENOENT`（这是修复前 Windows 上的必然结果）；
正文与工具卡都正常；续聊（第二条消息）能接上同一会话。

**不对时**：
- 仍然 ENOENT / 找不到命令 = `CODEX_BIN` 解析失败。`config.js` 的默认值是
  `~/.npm-global/bin/codex`（POSIX 布局），Windows 上不存在时**现在会自动回落到 PATH**；
  若仍失败就设 `CODEX_BIN=codex` 或绝对路径
- 沙箱相关报错 = `NOVA_CODEX_SANDBOX` 设成 `read-only` / `workspace-write` / `off` 试

---

## 6. 远程节点（5 分钟，需要第二台机器）

在目标机器上：

```bash
# 把 apps/shell/agent-node 整个目录拷过去（它是自包含的，只依赖 ws）
cp .env.example .env      # 填 NOVA_CENTER_URL / NOVA_TOKEN / NODE_ID
npm install
node server.js
```

**期望**：控制台打印「已连接 Nova」「可用 agent: hermes, codex…」；
Nova 设置 → 远程节点里能看到它。

然后在 Nova 里选这个节点的 agent 发一句话。

**期望**：正文流式；**工具卡出现**（这是本轮新加的 `tool_call` 消息）；
点停止能真停。

**不对时**：
- 节点连不上 = `NOVA_CENTER_URL` 或 token 不对（服务端会 401）
- 有正文但没工具卡 = 节点版本旧（老版本只发 `tool` 文本），更新节点目录
- 全部失败 = 节点机器的 hermes/codex 路径不对，按第 4、5 节先在本机验一遍

---

## 7. CI 与评测（10 分钟）

```bash
npm run ci                  # 期望 5 步全绿
npm run eval:selfcheck      # 期望 10 道题：fixture 全部失败、solution 全部通过
```

**读结果时注意三档，不要混**：

- `ok` / `通过` = 真的验过了
- `skip` / `跳过` = **没验**，只是环境跑不了（缺依赖、禁管道式子进程）。装了依赖会变成 ok
- `FAIL` = 真问题

**期望**：
- `npm run ci` → `✓ CI 全绿`；其中「评测自检」应显示 `通过 N/10`。
  如果显示 `通过 9/10，1 条无法验证`，说明 t10（客户端↔服务端按行收发 JSON）需要
  **双向管道**，而当前环境禁止——这是环境限制，不是题目坏了。
- Python 那半若是 `通过 7 / 跳过 7`，说明 `kernel:install` 没跑过：跳过的是需要
  `aiosqlite` 的那 7 个。
- `npm run eval:selfcheck` 单独跑时的退出码：`0`=全部可用，`1`=有坏题，`2`=有题无法验证。

**不对时**：
- CI 里某条 Node 测试红 = 真 bug，按提示查
- `evals-manifest.test.js` 红 = 任务清单配置错（这个不用等评测跑完就能发现）
- self-check 某题 `solution` 没通过 = 那道题的 oracle 坏了，先修题再谈跑分

---

## 8. 收尾清理

远端还挂着一个探针分支 `probe/delete-test`。**这个必须手工删**——Gitee 的 OpenAPI
没有删分支的接口，实测这几种写法全部不可用：

```
DELETE /branches/{br}              → 405 Not Allowed
DELETE /branches/{br}?force=true   → 405 Not Allowed
DELETE /git/refs/heads/{br}        → 404 Not Found
POST   /branches/{br}/delete       → 405 Not Allowed
POST   /branches/delete            → 405 Not Allowed
```

到仓库 → 分支 → 删除即可。

---

## 最小路径（只有 5 分钟）

如果只跑三件事，跑这三个——它们覆盖了最容易静默失败的部分：

```bash
# ① 工具面完整（内置工具能否加载）
kernel\.venv\Scripts\python.exe -c "import sys;sys.path.insert(0,'kernel');from nova_kernel.core.acp_server import _build_tool_registry as b;r=b();print(sorted(t.name() for t in r.list_inactive()))"

# ② 评测尺子没坏（题目本身）
npm run eval:selfcheck

# ③ CI 全绿（除评测外的四步）
NOVA_SKIP_EVAL_SELFCHECK=1 npm run ci
```

三项都过，说明**代码与题目都是好的**；剩下的差异只在"真实执行器装没装、连不连得上"。
