# Nova BUGLOG 台账

> 只记「静默失败」型缺陷：不报错、不崩，但行为和承诺不一致的。
> 每条必须有**可复现证据**，没有证据的怀疑不进本表。

---

## B-001 · git 工具可操作工作区外的仓库（工作区边界形同不存在）

- **发现**：2026-11-23，跑 `kernel/tests/test_*.py` 全套，`test_tool_workspace_guard` 失败
- **现象**：传 `C:\nonexistent-outside` 给 `git` 工具，返回 `Git error: /tmp/xxx/C:\nonexistent-outside`。
  路径没被拒绝，而是被**拼成工作区内的怪文件名**，然后交给 git 去报错。
- **根因**：`path_guard.resolve_within_workspace()` 用 `os.path.isabs()` 判断绝对路径。
  在 POSIX 上 `os.path.isabs("C:\\x")` 返回 `False`，于是越界意图被静默重写成工作区内相对路径。
- **修法**：识别盘符（`X:`）与 UNC（`\\\\host`）前缀，POSIX 上直接判越界；
  `NOVA_ALLOW_OUTSIDE_WORKSPACE=1` 仍可显式豁免。
- **影响面**：`git` / 文件读写等所有走 path_guard 的工具。属安全边界漏口子，非功能性小问题。
- **回归**：`test_tool_workspace_guard.py` 5/5 通过。

## B-002 · 回滚 `remove_created` 恒判定 0 个新建文件

- **发现**：同日全套测试，`test_checkpoint.py::test_remove_created_is_opt_in` 间歇失败（单独跑通过，连跑失败）
- **现象**：快照后新建文件，`restore(dry_run, remove_created=True)` 报 `to_delete = 0`，
  真正执行则新建文件**全部残留**——回滚干不干净，用户看不出来。
- **根因**：判据是 `mtime > created`。实测 `created = 1795431702.829`、
  `mtime = 1795431702.8287296`，早 **0.18 毫秒**，同一毫秒内新建的文件被判成旧文件。
  单独跑机器较慢跨了毫秒边界就"通过"，这正是间歇性的来源。
- **修法**：引入 `NEW_FILE_TOLERANCE = 1.0` 秒容差；误删风险由"文件不在快照清单内"这道前提兜住。
- **影响面**：`checkpoint`/`rollback` 工具的 `remove_created=true`。
- **回归**：`test_checkpoint.py` 14/14 通过；全量 36/36。

## B-003 · evals self-check 在接管式 stdio 环境下每题慢 ~20s，被外部终止时留孤儿进程

- **发现**：2026-11-30，在 AutoClaw 执行器（接管式 stdio）里跑 `node evals/run.js --self-check`
- **现象**：单题 t11（纯文件任务，各阶段手工复现合计 ~1.4s）在 self-check 里要 23s；
  11 题全量 ≈ 4 分钟量级。父进程被外部超时终止后，`node .nova-solution.js` 孙进程残留。
- **根因**（两个叠加）：
  1. pipe-shim 靠 NODE_OPTIONS 注入给**每个**校验子进程，而每个被注入进程加载时
     各自跑一次管道探测（`spawnSync(node -e ok, timeout: 20000)`）。在接管式
     stdio 环境里这个探测最坏吃满 20s——同一探测在正常环境 66ms。
  2. `runShellToFiles` 用 `spawnSync(cmd, {shell: true})`：超时（ETIMEDOUT）只杀
     cmd.exe 外壳，node 孙进程不被杀，成为孤儿。
- **修法**（两条根因都已修，2026-12-07）：
  1. 根因 1：run.js 启动时探测**一次**（timeout 压到 5s），结果二选一广播——
     管道正常：不注入 shim（子进程零开销）；管道不可用：注入 shim +
     `NOVA_PIPE_SHIM=1`（shim 的 FORCED 分支直接激活，子进程跳过各自探测）。
  2. 根因 2：`runShellToFiles` 不再用 `spawnSync(cmd, {shell:true})`。简单命令
     按 argv 直接 spawn 目标进程，`child.pid` 就是进程树根；超时按 pid 精确杀
     这棵树（Windows `taskkill /PID /T /F`，POSIX 进程组 SIGKILL），不按名字扫全局。
     含管道/重定向的命令才退回 shell。
     **没有上 Job Object**：Node 无原生 API，引入 native 模块的成本高于收益；
     去掉 shell 中间层后进程树已可精确定位，不再产生孤儿。
- **回归**：`--self-check --only t11-search-discipline` 单题耗时 23s → 亚 5s；
  `tests/pipe-shim.test.js` 既有断言不动（shim 自身行为零变化）；
  `tests/evals-orphan.test.js` 新增 2 条：超时返回 124 且孙进程不再写文件。

---

## 教训

两条都是**同一个模式**：判据在"正常路径"下成立，在边界条件下静默失效，
而失败方向都指向"看起来做了，其实没做"。凡是"是否越界""是否新建"这类判断，
必须有容差/显式前缀识别，不能依赖 `os.path.isabs`、浮点时间戳这种恰好能用的东西。
