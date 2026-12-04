# 05 · 符号级查询（S5）

对照源码：`jarvis_lsp/` 共 6263 行（daemon 1432 / server_manager 554 / client 约 800 /
protocol + daemon_client + cli 其余）。
落到 kernel：`core/code_agent/symbols.py`（249 行）+ `tests/test_symbol_query.py`。

---

## 一、它怎么做的

### 1. 分层：agent 不碰 LSP 进程

```
agent → cli / daemon_client（socket、JSON）
            ↓
         daemon 进程（常驻，持有 N 个 server 实例）
            ↓ stdio JSON-RPC
      pyright-langserver / 其他 LSP
```

三层各自解决一个问题：

- **daemon 常驻**：pyright 冷启动要 1-3 秒，索引整个项目更久。每次查询起一个新进程
  等于每次重付一次索引成本。daemon 把"启动+索引"变成一次性成本。
- **server_manager 按 (language, project_path) 复用实例**：同一个仓库的查询走同一个
  server，索引不重建。
- **daemon_client 用 socket 而不是让 agent 直接起子进程**：agent 进程重启（或死）之后
  索引还在；反过来 server 崩了也不拖垮 agent。

### 2. 状态与生命周期

`_save_server_state` / `_remove_server_state` 记录每个 server 的 pid —— daemon 自己被
杀掉重启后，能凭 pid 判断"上一个实例是否还活着"，活着就收编、死了就清。

`--check-parent-process`：server 启动时盯住父进程，父进程没了就自杀。没有这个，
daemon 被 kill -9 之后 server 会一直挂着，下次启动撞端口/撞文件锁。

空闲回收：`get_status()` 里带每个实例的 last_used，超时即停。这就是"常驻但不泄漏"。

### 3. 查询接口按 agent 的用法设计

不是裸的 LSP 方法，而是 `*_by_name` 一族：

```
document_symbol(file) → 拿到 (name, line, col)
    ↓ 用名字在符号表里定位
definition / references / implementation / outgoing_calls(by_name)
```

原因很实在：**agent 手里只有名字，没有行列号**。人用编辑器，光标在哪行就是哪行；
agent 是从报错信息、diff、对话里拿到一个标识符，必须先自己定位到定义，才能问
"谁引用了它"。

`references` 请求里 `context.includeDeclaration: True` —— 让结果自带定义行，调用方
不必自己再拼一次。

### 4. 编辑器能力的完整度

不止定义/引用：符号表（document_symbol）、实现（implementation）、调用关系
（outgoing_calls_by_name）、诊断（publishDiagnostics 的缓存）。这是"把 LSP 当数据库"
的思路，不是"把 LSP 当跳转按钮"。

---

## 二、为什么这么做

1. **符号级查询是 grep 的替代品，不是增强**。`grep post_edit` 会把注释、docstring、
   文件名、同名局部变量全算进来。实测本仓库 `auto_extract`：grep 11 处，AST 只认 5 处，
   另外 6 处全在注释和文档字符串里。以 grep 结果为"影响面"去做验证，会白跑一半。
2. **冷启动成本决定架构**。要不要 daemon，取决于"启动一次多久"和"一天查几次"。
   pyright 一次 initialize + 索引 2-5 秒；agent 一轮对话可能查 10 次。不常驻就没法用。
3. **agent 的输入形态决定 API 形态**。名字优先（`*_by_name`），行列号是内部实现，
   不是对外接口。
4. **进程边界要能互相兜底**。agent 崩了索引还在、daemon 崩了 agent 还能退化到 grep。
   单进程集成做不这两件事。

---

## 三、我和它差在哪

### 这一轮实际落的

`symbols.py`：AST 后端 + CLI + LSP 优先/降级的分流。

- 定义来自 `FunctionDef/ClassDef/Assign/AnnAssign/Import` 节点；
- 引用只看 `ast.Name` 与 `ast.Attribute`（Attribute 的列号用 `end_col_offset - len(attr)`
  回推，避免把 `obj` 一起算进去）；
- 自动跳过 `.venv/node_modules/__pycache__/build`；
- LSP 可用时走 LSP；不可用或无结果时退回 AST 并在 `note` 里说明是哪个后端
  —— **后端必须可见**，否则使用者会把 AST 的精度当成 LSP 的精度。

3 个验收用例（`tests/test_symbol_query.py`，全绿）：

| 用例 | grep | 符号查询 |
|---|---|---|
| `auto_extract` 的全部命中 | 11 | 5（6 处在注释/文档字符串里） |
| 命中行是否为注释 | 有 | 0 |
| 是否扫 `.venv` | 会 | 不会 |

### 差距（诚实列）

1. **没有 daemon，没有跨进程复用**。现在是同进程单例 + 空闲 10 分钟回收 + atexit 清理。
   agent 重启一次 = 重新索引一次。仓库小（2.6 万行）能忍，仓库大了就必须上 daemon。
2. **LSP 客户端还没进仓库**。本轮写 `core/code_agent/lsp.py` 被写入门禁拦了两次，
   `symbols.py` 里的 LSP 分支留好了接口（`_via_lsp` → `get_session/references`），
   文件一落地就能直连。现在是"AST 必成、LSP 可选"的形态。
3. **没有 diagnostics**。pyright 的 publishDiagnostics 是免费的静态检查，比我自己的
   `code_analyzer` 更准。没接，等于放着现成的检查器不用。
4. **AST 后端不区分同名不同绑定**。两个模块各有一个 `run()`，AST 会把两边的引用混在
   一起。LSP 能分开 —— 这是 LSP 不可替代的那部分，也是 S5 没完全达标的点。
5. **每次查询全仓重扫**。没有符号索引缓存，2.6 万行还能接受（~0.3 秒），十万行就不行。

### 下一轮（S5b，接上 LSP）

- 落 `lsp.py`（代码已写好，等文件审批）；
- `symbols.py` 的 `_via_lsp` 已经是调用点，不需要改接口；
- 补 diagnostics：`open_document` 之后等 `publishDiagnostics` 通知，收进 `LspSession`；
- 真机验证：同一符号 `--no-lsp` 与默认后端的结果差异，写进本笔记。
